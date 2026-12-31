import { foldersOfPod, onlyOptionalFoldersDiffer, sandboxFoldersRevision, startedWithoutFolders } from "./tools-sandbox-workspace.js";
import { CapabilityCatalog, capabilityHash, ownedAndStaticCapabilityInventory, withWorkflowsOn, capabilityOwnership, visibleCapabilitySource, parseCapabilityRef, resolveCapabilitySource, workspaceCapabilityHits, type CapabilitySelection, type CapabilitySource, type CapabilityState } from "./capability-catalog.js";
import { captureMcpServicePeriods, declareBuiltinToolIdentities, identityRegistry, isBuiltinToolDefinition, packageToolOrigin, mcpCanonicalServerId as mcpCanonicalServerIdFor, mcpDeclaredToolNames, mcpPackageServicePeriod, mcpStdioRunAsConflict, mcpTransportBindingOf } from "./identity-registry.js";
import { boundSessionIdentity, resolveSessionIdentityId, storedIdentityBinding } from "./identity-sessions.js";
import { listLogicalIdentities, LogicalIdentityCatalogError, LOGICAL_IDENTITY_BINDING_UNRESOLVED, LOGICAL_IDENTITY_OWNER_UNKNOWN, type LogicalIdentityCatalog, type LogicalIdentityPickerContext } from "./logical-identity-catalog.js";
import { cliBuiltinIdentityBinding, defaultOnlyCallerIdentity, evaluateToolIdentity, mcpPreCallDecision, mcpToolIdentityDecision, TOOL_CALLER_DENIED, toolIdentityBinding, toolIdentityCallDecision, toolIdentityHookDecision, markMcpToolOrigin, markSandboxTool, markSessionToolOrigin, type McpSessionServers, type SessionToolBindingView } from "./tool-identity-check.js";
import { cliToolsOfPermissionKind, COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "./builtin-tool-names.js";
import { systemSender } from "./message-sender.js";
import { bindCapabilities, nextCapabilityState, validatePackageRequest } from "./capability-runtime.js";
import { mcpAllowlistAdmits, mcpServerServesIdentity, type McpAllowlistAgent } from "./mcp-loader.js";
import { baseAgentInstructions, resolveBaseAgentPolicy } from "./base-agent-policy.js";
import { NativeTaskAccess, NATIVE_SYNCHRONOUS_TOOLS, NATIVE_TASK_NAMES, type NativeTaskName, type NativeTaskTools } from "./native-task-policy.js";
import { linkSkillFolders, materializeManagedAdoptionSnapshot, removeManagedAdoptionSnapshot, resolveWorkspaceAdoption, keepOfferedAdoption, RepoAgentAccess, type AdoptionSource, type AdoptionSourceKind } from "./workspace-repo-agents.js";
import { attachedFoldersOf, loadsFromSandbox, parseSkillFile, resolveWorkspaceLoads } from "./workspace-loads.js";
import { withWorkspaceLoad } from "./capability-catalog.js";
import { NATIVE_BUILTIN_AGENTS, NATIVE_EXCLUDED_TOOLS, UNADOPTED_RUNTIME_TOOLS, nativeSubagentGuidance, sandboxNativeTaskGuidance, nativeSubagentDefinitions, nativeSubagentHooks, guardNativeExternalTools, limitNativeAgents, nativeWorkflowToolLimit, assertNativeMcpSelection, assertNativeMcpEntries } from "./native-subagents.js";
import type { FeatureFlagCache } from "./feature-flag-cache.js";
import { createFeatureTools, FEATURE_OPERATION_SPECS } from "./feature-tools.js";
import { createMotdTools, MOTD_OPERATION_SPECS, type MotdArtifactImage } from "./motd-tools.js";
import { MotdError, MOTD_IMAGE_MAX_BYTES, type MotdImageInput, type MotdViewer } from "./motd-store.js";
import { FeatureFlagError, TOOLS_SANDBOX_FEATURE, isAlwaysOn, type FeatureOwner } from "./feature-flags.js";
import { createDecideTool, createDecisionCatalogReader, DECIDE_TOOL_NAME, type DecideToolHost, type DecisionCatalogSnapshot } from "./decision-tools.js";
import type { FeatureViewer } from "./feature-store.js";
import type { SectionOverride, SessionConfig, SystemMessageConfig, Tool } from "@github/copilot-sdk";
import type { SessionHooks as CopilotV2SessionHooks } from "@microsoft/copilot-sdk";
import {
    BYOK_CLIENT_PREFIX,
    COPILOT_V2_CLIENT_PREFIX,
    buildCopilotV2SessionModelConfig,
    copilotIntegrationEnv,
    createCopilotClient,
    isCopilotClientV1,
    isCopilotClientV2,
    needsByokRequestCompatibility,
    prepareToolsForSdkVersion,
    selectUtilityModel,
    stopCopilotClient,
    type AnyCopilotClient as CopilotClient,
    type AnyCopilotSession as CopilotSession,
    type BuiltCopilotSessionModelConfig,
} from "./copilot-client.js";
import { parseCopilotSdkVersionEnv, resolveCopilotSdkVersion, type CopilotSdkVersion } from "./copilot-sdk-version.js";
import { CopilotRuntimeMonitor, COPILOT_RUNTIME_EXIT_MARKER, describeCopilotRuntimeExit, transportLossMessage, type CopilotRuntimeExit } from "./copilot-runtime-monitor.js";
import { runtimeMetrics } from "./runtime-metrics.js";
import { ManagedSession, SET_SESSION_WORKSPACE_IN_SANDBOX_DESCRIPTION, TASK_CANCEL_WAIT_MS, type LostRuntimeShells } from "./managed-session.js";
import { killListedShells, listedShellTask, type ListedShell, type ProcessIdentity } from "./process-tree.js";
import { isPinnedAgentPackageId, pinnedAgentPackageId } from "./agent-package-pins.js";
import { readWorkflowPackagePins, refuseLostWorkflowTool, retryWorkflowPackageCheck, withoutWorkflowPackageCheck, workflowUnavailableToolMessages, WorkflowPackageCheckError, type WorkflowCapabilitySnapshot, type WorkflowToolLabels } from "./workflow/package-pins.js";
import { discardLocalDir, removeLocalSessionDir, type SessionStateStore } from "./session-store.js";
import { callChangesWorkingFolder, sameFolder, sameWorkingFolder, scanSandboxHomeFolder, type RepoScan } from "./workspace-check.js";
import { workspaceReleaseReason, readWorkflowWorkspace, workflowWorkspaceDefaultsSnapshot,
    workflowWorkspaceSnapshot } from "./workspace.js";
import { attachSessionFolders, foldersOfSession, heldFolderOf, sandboxOfSession } from "./session-folders.js";
import { SESSION_STATE_MISSING_PREFIX, type AbortTurnResult, type ManagedSessionConfig, type SerializableSessionConfig, type WorkspaceAdopt, type WorkspaceProvider } from "./types.js";
import type { ModelDescriptor, ModelProviderRegistry, ToolCatalogCapability } from "./model-providers.js";
import { applyReasoningEffortToProviderConfig, catalogModelNames, providerTypeUsesWorkloadIdentity } from "./model-providers.js";
import { clipDescription, sessionCanReadWorkerDisk, SKILL_METADATA_FILES, skillsIndexLines } from "./skills.js";
import { SKILL_FILES_CALL } from "./tools-sandbox-call-end.js";
import { nothingFromSandbox, scanRepoInSandbox } from "./tools-sandbox-repo-scan.js";
import { SandboxSessionFiles } from "./tools-sandbox-session-files.js";
import { copySkillFilesToSandbox, formatSandboxSkillNote } from "./tools-sandbox-skill-files.js";
import { identityFactsDisabledError, identityOwnerTokenToolNames } from "./identity-sessions.js";
import { createFactTools } from "./facts-tools.js";
import { createToolFactsAccessor } from "./tool-facts-accessor.js";
import { createScriptSessionTools } from "./workflow/session-tools.js";
import { createCanvasOperations } from "./canvas-operations.js";
import { normalizeCanvasResponseContract } from "./canvas-app-manifest.js";
import { canonicalJson } from "./workflow/json.js";
import { WORKFLOW_TOOL_POLICY, WorkflowToolAuthorityError, WorkflowToolChangedError, checkWorkflowContract, compareWorkflowTool, captureWorkflowTools, isWorkflowCanvasTool, isWorkflowControlTool, readWorkflowToolBinding, workflowAgentStepBinding, workflowParentContextUnavailable, workflowToolPermission, workflowToolAliases, workflowToolGrant, workflowToolGrantHashMatches,
    type WorkflowToolBinding, type WorkflowToolGrant, type WorkflowAgentToolContext } from "./workflow/tool-policy.js";
import { captureWorkflowAgentStepBinding, workflowAgentGrantedToolNames, workflowAgentSelections, workflowAgentToolOffer, type WorkflowAgentToolOffer } from "./workflow/agent-tools.js";
import { CapabilityGrantError, isCapabilityToolGrant, isToolCeiling } from "./tool-grant.js";
import type { WorkflowIRAgent } from "./workflow/compiler.js";
import type { WorkflowAgentDefinition } from "./workflow/agent-host.js";
import { COPILOT_NATIVE_TOOL_NAMES, WORKFLOW_SCRIPT_CALL_NAME } from "./reserved-tool-names.js";
import { createWorkflowToolExecutor, type WorkflowToolExecutor } from "./workflow/tool-executor.js";
import type { WorkflowScriptSandbox } from "./workflow/sandbox-runner.js";
import type { WorkflowScriptInvocation } from "./types.js";
import { WORKFLOW_CONTEXT_STUB, WORKFLOW_INSIDE_LIMITS_GUIDANCE, WORKFLOW_SKILLS_DIR, WORKFLOW_TEST_MODE_SKILLS_DIR, withWorkflowSkillsListed, workflowAwareSchedulingTool, workflowSessionGuidance, type WorkflowContextMode } from "./workflow/guidance.js";
import { workflowTestModeFromEnv } from "./workflow/test-mode-switch.js";
import { WORKFLOW_AGENT_COMPLETION_TOOL } from "./workflow/compiler.js";
import { workflowDefinitionMcpPermission, workflowDefinitionMcpToolFilters } from "./workflow/input-policy.js";
import { createGraphTools } from "./graph-tools.js";
import { createInspectTools, NO_VIEWER, type InspectViewer } from "./inspect-tools.js";
import { holdsManagerBundle } from "./agent-manager-tools.js";
import { WorkflowStoreError } from "./workflow/store-primitives.js";
import { SYSTEM_WORKFLOW_LOCKED, isSystemWorkflowManagerSession } from "./workflow/system-workflow-policy.js";
import { createProviderTools, holdsProviderTools } from "./provider-tools.js";
import { PROVIDER_REMOVED_MODEL_SOURCE } from "./provider-budgets.js";
import { ToolsSandboxProviderRegistry, type ToolsSandboxProviderRegistryView } from "./null-tools-sandbox.js";
import { AdminContributionRegistry } from "./tools-sandbox-admin.js";
import {
    CatalogToolsSandboxManagementStore,
    ToolsSandboxManagementService,
    type ToolsSandboxCallerPrincipal,
} from "./tools-sandbox-management.js";
import {
    createToolsSandboxTools,
    holdsToolsSandboxAdminTools,
    TOOLS_SANDBOX_TOOL_NAMES,
} from "./tools-sandbox-tools.js";
import { attachWorkloadIdentity } from "./wif-credentials.js";
import { pinToolsNeverDefer } from "./tool-pinning.js";
import type { SessionCatalog } from "./cms.js";
import { resolveEffectiveSpawnOwner, SYSTEM_USER_PRINCIPAL, type UserPrincipal } from "./cms.js";
import { eligibleModelProviderIds } from "./model-eligibility.js";
interface SpawnToolAuthority {
    parent: Awaited<ReturnType<SessionCatalog["getSession"]>> | undefined;
    owner: WorkflowToolBinding["owner"] | null;
}
import { evaluateRoleObservation, evaluateSessionAccess, isOwnerOnlyArtifact, systemSessionsReadable } from "../api/src/session-authz.js";
import { ARTIFACT_TRUSTED_CONTROL_TOOL_NAMES, ownerOnlyArtifactMessage } from "./artifact-tools.js";
import { validateAdminScope, type AdminScope } from "../api/src/admin-scope.js";
import {
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    ToolsSandboxError,
    ToolsSandboxProviderError, canonicalizeJsonRfc8785, stripUndefinedSchemaFields,
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
    validateToolsSandboxProfile,
    type ToolsSandboxBinding,
    type ToolsSandboxManagedResult,
    type ToolsSandboxCatalog,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxProfile,
    type ToolsSandboxWorkspace,
    isToolsSandboxError,
    sandboxHomeFolder,
} from "./tools-sandbox.js";
import {
    BASH_BUILT_IN_TOOL_NAMES,
    EMPTY_MANAGED_TOOL_SCHEMA,
    MANAGED_SANDBOX_CANCEL_CALL_TOOL,
    MANAGED_SANDBOX_READ_OUTPUT_TOOL,
    POWERSHELL_BUILT_IN_TOOL_NAMES,
    WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES,
    boundWorkerToolResult,
    buildToolsSandboxRoutingTable, MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    deriveInjectiveAgentCallId,
    filterManagedCustomAgents,
    formatManagedToolResultForModel,
    listNamesTool,
    mcpToolNames,
    sandboxMcpToolName,
    prepareManagedToolsForSdkVersion,
    READ_ONLY_NATIVE_TASK,
    readManagedOutputPage,
    resolveChildToolsSandboxInheritance,
    selectToolsSandboxToolFamily,
    type MissingAgentTool,
    type RegisteredToolCandidate,
    type ToolsSandboxExecutorCapabilities,
    type ToolsSandboxRoutingTable,
    type ToolsSandboxSessionBindingView,
    type ToolsSandboxToolFamily,
} from "./tools-sandbox-routing.js";
import {
    ToolsSandboxDispatcher,
    hashEffectiveGrants,
    type ManagedToolCallJournalStore,
    type ToolsSandboxAuthorityBindingRow,
    type ToolsSandboxAuthoritySandboxRow,
    type ToolsSandboxAuthorityStore,
    type ToolsSandboxRunningDefinitions,
    type ToolsSandboxTurnDefinitions,
    type ToolsSandboxWriterLeaseStore,
    encodeToolsSandboxSourceCallId,
    type WorkflowStepOfCall,
} from "./tools-sandbox-journal.js";
import { EARLIER_CALLS_LISTED } from "./tools-sandbox-earlier-calls.js";
import { findOverlappingWorkerRoots } from "./tools-sandbox-windows-path.js";
import { declaredBuiltInTool } from "./tools-sandbox-text-tools.js";

export interface ToolsSandboxOpenListedProfiles {
    readonly providerId: string;
    readonly profiles: readonly ToolsSandboxProfile[];
}

export interface ToolsSandboxSessionOpenCapabilities {
    readonly capabilities: ToolsSandboxExecutorCapabilities;
    readonly listedProfiles?: ToolsSandboxOpenListedProfiles | null;
    /** The profile revision that the capabilities belong to; absent: the revision of the binding. */
    readonly profileRevision?: string | null;
    readonly profileSnapshot?: ToolsSandboxProfileSnapshot | null;
}

export interface ToolsSandboxRuntimeWiring {
    readonly providers: ToolsSandboxProviderRegistry | ToolsSandboxProviderRegistryView;
    readonly authority: ToolsSandboxAuthorityStore;
    readonly journal: ManagedToolCallJournalStore;
    readonly writerLeases: ToolsSandboxWriterLeaseStore;
    readonly ownerId?: string;
    /** Carries out the stop of this sandbox at once, instead of with the next pass of the Cleanup run. Never throws. */
    readonly releaseStoppedSandbox?: (sandboxId: string) => void;
    readonly describeWorkspace?: (
        sessionId: string,
        binding: ToolsSandboxSessionBindingView,
        sessionWorkspace?: import("./types.js").SessionWorkspace | null,
        sessionDefaults?: import("./types.js").WorkspaceDefaultsRecord | null,
    ) => Promise<ToolsSandboxWorkspace | null | undefined>;
    readonly resolveSessionOpenCapabilities?: (
        sessionId: string,
        binding: ToolsSandboxSessionBindingView,
        opts?: { readonly toolFamily?: ToolsSandboxToolFamily },
    ) => Promise<ToolsSandboxSessionOpenCapabilities>;
}

/**
 * How long a resolved inspect viewer may be reused before it is looked up
 * again. Bounds how long a privilege change takes to bite; short enough that
 * a demotion lands within a turn or two, long enough that a chatty diagnostic
 * turn does not re-query per tool call.
 */
const INSPECT_VIEWER_TTL_MS = 30_000;
import type { FactStore } from "./facts-store.js";
import { isEnhancedFactStore } from "./facts-store.js";
import type { GraphStore } from "./graph-store.js";
import { buildKnowledgePromptBlocks, loadKnowledgeIndexFromFactStore, buildEnhancedRetrievalPromptBlock, buildGraphReaderPromptBlock } from "./knowledge-index.js";
import { composeStructuredSystemMessage, extractPromptContent, mergePromptSections } from "./prompt-layering.js";
import { buildPromptLayersEventPayload, type PromptLayerDescriptor } from "./prompt-layers.js";
import { approvePermissionForSession, mcpPermissionMethod } from "./permissions.js";
import { workflowTestPermission } from "./workflow/test-agent-tools.js";
import { createHash, randomUUID } from "node:crypto";
import { readSnapshotMarker, readTurnSentinel, supportsVersionedSnapshots, writeSnapshotMarker, type SnapshotProbe } from "./snapshot-protocol.js";
import { DEFAULT_IDENTITY_MODE, IDENTITY_SESSIONS_DISABLED, IDENTITY_SESSION_DENIED, runAsMeRegistered, type SessionIdentityMode, identitySessionBasePrompt, identitySessionToolDeclarations, IDENTITY_TRANSPORT_INCOMPATIBLE, IdentitySessionError, ownerBoundSandboxRefusal, identitySessionsDisabledReason, IDENTITY_LOOKUP_UNAVAILABLE, identityTreeSettingFlags, identityLineageLookupRefusal, identityParentMissing, identityParentUnavailable, parentReadWithin, PARENT_READ_TIMEOUT_MS } from "./identity-sessions.js";
import { isTransientCmsError } from "./cms-retry.js";
import { runAsMeBlockerSummary, type RunAsMeEligibility } from "./identity-eligibility.js";
import { catalogSessionFeatures } from "./identity-features.js";
import { RESTRICTIVE_IDENTITY_FEATURES, REGULAR_SESSION_POLICY, LEGACY_RESTRICTED_SESSION_POLICY, type IdentitySessionPolicy } from "./identity-registry.js";
import { identityDiscoverySources, identityRouteRefusal, identityToolOffered, identityToolPolicy, identityToolRoute, identityToolRunnable, identityUsePackageRefusal, identityVisibleSelections, isIdentityFactsOffTool, isShellTool, type IdentityCapabilityToolDecision, type IdentityToolPolicyContext } from "./identity-tool-policy.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { identityMcpRelayServers, type IdentityMcpRelayHost } from "./identity-mcp-relay.js";
import { mcpServingBinding } from "./mcp-dispatch.js";
import { createMcpHttpGate, type McpHttpGateHost, type McpHttpGateUserSend } from "./mcp-http-gate.js";
import { createStdioHostRegistry, STDIO_HOST_TICKET_ENV, type StdioHostInfo, type StdioHostRegistry } from "./stdio-host.js";

const DEFAULT_SESSION_STATE_DIR = path.join(os.homedir(), ".copilot", "session-state");
const DEHYDRATE_STORE_MAX_RETRIES = 1;
const DEHYDRATE_STORE_RETRY_BASE_DELAY_MS = 0;
const SESSION_LOCK_BACKOFF_MS = [5_000, 10_000, 20_000] as const;
const SESSION_LOCK_MAX_WAIT_MS = 120_000;
const COPILOT_CLIENT_SHUTDOWN_TIMEOUT_MS = 10_000;
// The wait for a dropped handle's disconnect when its local files are not published (its runtime may be gone).
const UNPUBLISHED_DESTROY_DEADLINE_MS = 5_000;
/** The once-per-process warning that a stdio client started with no runtime bound to it (review S7). */
let runtimeUnclaimedWarned = false;
/**
 * Idle runtime stop (#331): how long a pooled Copilot runtime may run with no
 * warm session and no short-lived user before it is stopped. The worker's
 * default; 0 disables the stop. A SessionManager built without a value never
 * stops idle runtimes.
 */
export const DEFAULT_COPILOT_CLIENT_IDLE_STOP_MS = 30_000;
/** Bound on listing each warm session's background shells at shutdown, before its runtime stops. */
const SHUTDOWN_TASK_CANCEL_DEADLINE_MS = 5_000;
export const SESSION_LOCK_ACQUIRE_TIMEOUT_CODE = "PILOTSWARM_SESSION_LOCK_ACQUIRE_TIMEOUT";

export class SessionLockAcquireTimeoutError extends Error {
    readonly code = SESSION_LOCK_ACQUIRE_TIMEOUT_CODE;
    readonly sessionId: string;
    readonly operation: string;
    readonly waitedMs: number;

    constructor(sessionId: string, operation: string, waitedMs: number) {
        super(`can't acquire session lock for session ${sessionId} while running ${operation} after ${waitedMs}ms`);
        this.name = "SessionLockAcquireTimeoutError";
        this.sessionId = sessionId;
        this.operation = operation;
        this.waitedMs = waitedMs;
    }
}

export function isSessionLockAcquireTimeoutError(error: unknown): error is SessionLockAcquireTimeoutError {
    return Boolean(error && typeof error === "object" && (error as any).code === SESSION_LOCK_ACQUIRE_TIMEOUT_CODE);
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeError(error: unknown): Error {
    if (error instanceof Error) return error;
    return new Error(String(error));
}

/** Runtime 1.0.112 rejects duplicate external tool names on create and resume. */
export function assertUniqueRuntimeTools<T extends { name: string }>(tools: T[]): T[] {
    const counts = new Map<string, number>();
    for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
    const duplicates = [...counts].filter(([, count]) => count > 1).map(([name]) => name).sort();
    if (duplicates.length > 0) {
        throw new Error(`Copilot runtime tool declarations contain duplicate names: ${duplicates.join(", ")}`);
    }
    return tools;
}

/** Replace known declaration stubs with live definitions without admitting duplicate names. */
export function replaceRuntimeToolDeclarations<T extends { name: string }>(declarations: T[], replacements: T[]): T[] {
    if (replacements.length === 0) return declarations;
    const replacementNames = new Set(replacements.map(tool => tool.name));
    return [...declarations.filter(tool => !replacementNames.has(tool.name)), ...replacements];
}

/** Runtime 1.0.112 leaves tier-less models to their own preferred context tier. */
export function resolveCopilotContextTier(
    descriptor?: ModelDescriptor,
    requested?: string | null,
): import("./model-providers.js").ContextTier | undefined {
    const supported = descriptor?.supportedContextTiers ?? [];
    if (supported.length === 0) return undefined;
    if (requested && supported.includes(requested as any)) return requested as import("./model-providers.js").ContextTier;
    return descriptor?.defaultContextTier ?? "default";
}

/** Clear or retarget stale inherited effort before runtime 1.0.112 validates it. */
export function resolveCopilotReasoningEffort(
    descriptor?: ModelDescriptor,
    requested?: string | null,
): import("./model-providers.js").ReasoningEffort | undefined {
    if (!descriptor) return requested == null ? undefined : requested as import("./model-providers.js").ReasoningEffort;
    const supported = descriptor.supportedReasoningEfforts ?? [];
    if (supported.length === 0) return undefined;
    if (requested && supported.includes(requested as any)) return requested as import("./model-providers.js").ReasoningEffort;
    return descriptor.defaultReasoningEffort;
}

/** Fail before the stricter 1.0.112 runtime instead of silently discarding invalid catalog options. */
export function validateCopilotRuntimeSessionInput(
    input: { workingDirectory?: string; reasoningEffort?: string | null; contextTier?: string | null },
    descriptor?: ModelDescriptor,
): void {
    if (input.workingDirectory !== undefined && !path.isAbsolute(input.workingDirectory)) {
        throw new Error(`Copilot workingDirectory must be absolute: ${input.workingDirectory}`);
    }
    if (input.reasoningEffort != null && descriptor
        && !(descriptor.supportedReasoningEfforts ?? []).includes(input.reasoningEffort as any)) {
        throw new Error(`Model ${descriptor.qualifiedName} does not support reasoning effort '${input.reasoningEffort}'`);
    }
    if (input.contextTier != null && descriptor
        && !(descriptor.supportedContextTiers ?? []).includes(input.contextTier as any)) {
        throw new Error(`Model ${descriptor.qualifiedName} does not support context tier '${input.contextTier}'`);
    }
}

function hasInMemoryPermission(config: ManagedSessionConfig | undefined): config is ManagedSessionConfig & Pick<SessionConfig, "onPermissionRequest"> {
    return Boolean(config && "onPermissionRequest" in config && typeof config.onPermissionRequest === "function");
}

function hasInMemoryPolicy(config: ManagedSessionConfig | undefined): boolean {
    return hasInMemoryPermission(config)
        || Object.values(config?.hooks ?? {}).some(hook => typeof hook === "function");
}

function hasRequiredInMemoryPolicy(memory: NonNullable<WorkflowToolBinding["inMemory"]>,
    config: ManagedSessionConfig | undefined): boolean {
    const required = memory.policyComponents;
    return Boolean(required && config && (!required.permission || hasInMemoryPermission(config))
        && required.hooks.every(name => typeof Reflect.get(config.hooks ?? {}, name) === "function"));
}

type SessionTraceWriter = (message: string) => void;

function emitSessionManagerTrace(
    sessionId: string,
    message: string,
    options?: { trace?: SessionTraceWriter; level?: "info" | "warn" },
): void {
    const line = `[SessionManager] session=${sessionId} orch=session-${sessionId} ${message}`;
    if (typeof options?.trace === "function") {
        options.trace(line);
        return;
    }
    if (options?.level === "warn") {
        console.warn(line);
        return;
    }
    console.info(line);
}

function isMissingDehydrateSnapshotError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /Session state directory not ready during dehydrate/i.test(message);
}

/**
 * Issue 385: who tries a session's unconfirmed shells again after its runtime exit. "teardown": the handle is still
 * open, so its next teardown does, or its destroy when that teardown ran no kill after the exit. "shutdown": a worker
 * shutdown is stopping the runtime, and its own kill tries those of them that its list before the stop still found,
 * with what the handle kept since; an exit heard before that kill leaves it only the shells that kill fully covers.
 * "none": the handle was closed (destroyed), so nothing does.
 */
type LostShellRetry = "teardown" | "shutdown" | "none";

/** Issue 385: what a runtime exit did to a session's listed shells, for its trace. */
function describeLostRuntimeShells(shells: LostRuntimeShells, retry: LostShellRetry): string {
    const left = retry === "teardown" ? "kept for the next teardown"
        : retry === "shutdown" ? "the shutdown's kill tries only those its own list found" : "not retried";
    if (shells.error !== undefined) {
        return `background shells not ended: ${normalizeError(shells.error).message}; ${shells.tracked} listed shell(s) ${left}`;
    }
    if (shells.tracked === 0 && !shells.stale) {
        return shells.listed ? "no background shell was running at its last shell listing" : "no shell listing finished while it ran";
    }
    let text = `ended ${shells.ended} of ${shells.tracked} listed background shell(s)`;
    if (shells.unbound > 0) text += `, ${shells.unbound} unbound (not signalled)`;
    if (shells.unconfirmed > 0) text += `, ${shells.unconfirmed} unconfirmed (${left})`;
    if (shells.deferred) {
        text += `; ${shells.deferred} not signalled: the process table could not be read in full`;
        if (retry === "shutdown") text += " (the shutdown's kill tries them)";
    }
    if (shells.stale) text += "; the last shell list had failed or not finished";
    return text;
}

/** Issue 385: a shell the exit may have left running, or one it may have missed or could not signal, is a warning. */
function lostRuntimeShellsLevel(shells: LostRuntimeShells): "info" | "warn" {
    return shells.unconfirmed > 0 || shells.unbound > 0 || shells.stale || shells.error !== undefined ? "warn" : "info";
}

/**
 * Issue 385 (review C4-1, C5-1, C6-1, C7-1): the shells a worker shutdown kills after its stop. Its own list (or, when
 * that failed, the shells listed earlier) decides which shells and scopes: a shell it did not list is not brought back,
 * even when the handle still keeps it. An exit heard before this kill left it only the shells this kill covers: those
 * its list bound to the same process (or to none) and the same scope as the handle (review C10-1, C11-1;
 * ManagedSession's shutdownKillCovers must match this function). A listed shell whose task (pid and start) the handle
 * keeps gains the processes below it that the handle kept since (ListedShell.pending), for example from an exit heard
 * during the stop, and, when the list could not bind it again, the process identity the handle verified earlier. Not
 * the earlier scope. Each kept process is read again by pid and exact start before it is signalled. Nothing is bound
 * here.
 */
function withKeptPending(listed: ReadonlyArray<ListedShell>, kept: ReadonlyArray<ListedShell>): ListedShell[] {
    const keptByTask = new Map(kept.map((shell) => [listedShellTask(shell), shell] as const));
    return listed.map((shell) => {
        const earlier = keptByTask.get(listedShellTask(shell));
        if (!earlier) return shell;
        const identity = shell.identity ?? earlier.identity;
        if (!earlier.pending?.length) return identity === shell.identity ? shell : { ...shell, identity };
        const pending = new Map<string, ProcessIdentity>();
        for (const entry of [...(shell.pending ?? []), ...earlier.pending]) pending.set(`${entry.pid}:${entry.start}`, entry);
        return { ...shell, identity, pending: [...pending.values()] };
    });
}

/**
 * One loadable copy of a named agent.
 *
 * Agent-package scope shadowing means one agent NAME can be served by several
 * enabled packages at once (a shared copy plus per-user copies). Each copy is
 * a distinct prompt/descriptor; which one a session gets is decided per
 * session owner (`pickAgentCopyForOwner`), the same "own copy shadows shared"
 * rule the registry resolver applies. Non-package (deployment plugin) agents
 * carry no package fields.
 */
export interface AgentCopyEntry {
    prompt: string;
    /** V2 declared-skill composition excludes unrelated published packages. */
    baseV2Prompt?: string;
    /** Preloaded-skill prompt variant without skill folder paths for disk-restricted sessions. */
    promptWithoutSkillDirs?: string;
    /** V2 preloaded-skill prompt variant without skill folder paths for disk-restricted sessions. */
    baseV2PromptWithoutSkillDirs?: string;
    /** Current named-agent declarations; [] explicitly means no additional tools. */
    toolNames?: string[];
    initialRequiredTool?: string;
    workflows?: string[];
    nativeTaskTools?: NativeTaskTools;
    /** The agent's platform tool ceiling (agent front matter, schemaVersion 6); absent means none. */
    toolCeiling?: string[];
    /** The agent runs only as a top-level session (agent front matter, schemaVersion 6). */
    rootOnly?: boolean;
    kind: "app-agent" | "app-system-agent" | "pilotswarm-system-agent";
    descriptor?: import("./prompt-layers.js").PromptLayerDescriptor;
    namespace?: string | null;
    packageId?: string;
    packageScope?: "shared" | "user";
    packageOwner?: { provider: string; subject: string } | null;
    /**
     * Set on the copy of an exact earlier package revision that a worker
     * installed for sessions pinned to it (workflow package pins, R18;
     * agent-package-pins.ts): its content hash. Such a copy is never a
     * default: only a binding to its own `packageId` selects it.
     */
    pinnedRevision?: string;
}

/**
 * The lookup value for one agent name: a deterministic default copy
 * (deployment code beats shared package beats user package), plus every copy
 * when the name is served by more than one.
 */
export interface AgentPromptEntry extends AgentCopyEntry {
    copies?: AgentCopyEntry[];
}

export class PackageToolBindingError extends Error {
    readonly code = "PACKAGE_TOOL_REQUIRES_BOUND_AGENT";

    constructor(readonly toolName: string) {
        super(`Package tool "${toolName}" requires its owning named-agent definition. Use ps_list_agents to find its named agent, then call spawn_agent with the exact agent_name and your assignment in task.`);
        this.name = "PackageToolBindingError";
    }
}

export class BoundAgentPackageUnavailableError extends Error {
    readonly code = "BOUND_AGENT_PACKAGE_UNAVAILABLE";

    constructor(readonly packageId: string, message = `The bound agent package "${packageId}" is no longer available to this session.`) {
        super(message);
        this.name = "BoundAgentPackageUnavailableError";
    }
}

/** A root-only agent (front matter rootOnly) was bound as a child, a Workflow agent node, or where its place is unknown. */
export class AgentPlacementError extends Error {
    readonly code = "AGENT_ROOT_ONLY";
    readonly status = 400;

    constructor(message: string) {
        super(message);
        this.name = "AgentPlacementError";
    }
}

/** Key under which a package copy's per-agent config (MCP) is registered. */
export function packageAgentKey(packageId: string, agentName: string): string {
    return `pkg\u0001${packageId}\u0001${agentName}`;
}

/** Owner key used to match a session owner against a package copy's owner. */
export function agentOwnerKey(owner?: { provider?: string | null; subject?: string | null } | null): string | null {
    return owner?.provider && owner?.subject ? `${owner.provider}\u0001${owner.subject}` : null;
}

/**
 * Which copy of an agent name does THIS session get?
 *
 * Runs per turn, so enabling/disabling a copy re-resolves exactly like a
 * republish does — live sessions follow the registry's current answer, they
 * are not pinned to a copy.
 *
 * FAIL CLOSED, matching resolveAgentDefinitionForCaller: a user-scope copy is
 * PRIVATE to its owner, and the worker holds every tenant's copies at once.
 * The order is (1) the session owner's OWN user copy, (2) the best copy that
 * is public by construction — a deployment agent or a shared package. A
 * user-scope copy owned by someone ELSE is NEVER served, even when it is the
 * only copy of the name left: returning it would leak that owner's prompt,
 * MCP grants, and tool handlers into this session (they all follow the copy
 * picked here). undefined means "no package overlay for this session" — the
 * same outcome as the agent having been deleted, which is correct.
 */
export function pickAgentCopyForOwner(
    entry: AgentPromptEntry | undefined,
    ownerKey: string | null,
): AgentCopyEntry | undefined {
    if (!entry) return undefined;
    const all: AgentCopyEntry[] = entry.copies?.length ? entry.copies : [entry];
    const copies = all.filter((copy) => !copy.pinnedRevision);
    if (ownerKey) {
        const own = copies.find(
            (copy) => copy.packageScope === "user" && agentOwnerKey(copy.packageOwner) === ownerKey,
        );
        if (own) return own;
    }
    // The best PUBLIC copy, BY RANK not insertion order: a deployment agent
    // (no packageScope) outranks a shared package, matching the worker's
    // _finalizeAgentPromptLookup default. copies[] preserves load order, so
    // picking by find() alone could hand back a shared package while a
    // deployment agent of the same name exists — the two would disagree about
    // which copy is the default. Never a foreign private copy, at any rank.
    return copies.find((copy) => copy.packageScope == null)
        ?? copies.find((copy) => copy.packageScope === "shared")
        ?? undefined;
}

/** Resolve an already-authorized exact package copy while rechecking owner visibility. */
export function pickAgentCopyByPackageIdForOwner(
    entry: AgentPromptEntry | undefined,
    packageId: string,
    ownerKey: string | null,
): AgentCopyEntry | undefined {
    if (!entry || !packageId) return undefined;
    const copies = entry.copies?.length ? entry.copies : [entry];
    const copy = copies.find((candidate) => candidate.packageId === packageId);
    if (!copy) return undefined;
    if (copy.packageScope !== "user") return copy;
    return agentOwnerKey(copy.packageOwner) === ownerKey && ownerKey !== null
        ? copy
        : undefined;
}

/** Worker-level defaults — applied to every session. */
export interface WorkerDefaults {
    /**
     * Workflow package pins (R18): install the exact earlier package
     * revision a pinned bound package id names (agent-package-pins.ts) on this
     * worker, before such a session's copy is resolved; false when it cannot
     * be served.
     */
    ensurePinnedAgentPackageRevision?: (packageId: string) => Promise<boolean>;
    getCapabilitySources?: () => CapabilitySource[];
    getWorkflowCapabilitySnapshot?: (binding: WorkflowToolBinding, labels?: WorkflowToolLabels, load?: boolean,
        checked?: WorkflowCapabilitySnapshot) => Promise<WorkflowCapabilitySnapshot>;
    getAgentPackagesEpoch?: () => number;
    /** Host-reserved fact key prefixes, see PilotSwarmWorkerOptions.reservedFactPrefixes. */
    reservedFactPrefixes?: string[];
    /**
     * Resolved by PilotSwarmWorker through resolveNativeSubagents (always
     * "sync"). Only a SessionManager built directly (tests, embedders) can
     * still pass "off" to run without native tasks.
     */
    nativeSubagents?: "off" | "sync";
    frameworkBasePrompt?: string;
    frameworkBaseToolNames?: string[];
    appDefaultPrompt?: string;
    appDefaultToolNames?: string[];
    /** Backward-compatible alias for older code paths/tests. */
    systemMessage?: string;
    /** Raw prompt lookup for named and system agents bound directly to sessions. */
    agentPromptLookup?: Record<string, AgentPromptEntry>;
    /** Descriptor for the PilotSwarm framework base layer (from system default.agent.md). */
    frameworkBaseDescriptor?: import("./prompt-layers.js").PromptLayerDescriptor;
    /** Descriptor for the app default layer (from app default.agent.md or inline config). */
    appDefaultDescriptor?: import("./prompt-layers.js").PromptLayerDescriptor;
    /** Skill directories to pass to the Copilot SDK. */
    skillDirectories?: string[];
    /** V2 only: SDK-visible skill dirs after filtering by the session owner's verified package provenance. */
    getBaseV2SkillDirectories?: (owner: FeatureOwner | null) => string[];
    /** Custom agents to pass to the Copilot SDK. */
    customAgents?: Array<{ name: string; description?: string; prompt: string; tools?: string[] | null; skills?: string[]; mcpServers?: Record<string, any> }>;
    /**
     * Every registered skill (deployment + packages), held BY REFERENCE from
     * the worker. Progressive discovery: the base prompt carries a one-line
     * index of names and descriptions, and the `load_skill` tool returns a
     * body on demand — nothing is inlined unless an agent declares it.
     */
    skills?: Array<{ name: string; description: string; prompt: string; dir?: string }>;
    /**
     * Private skills from USER-scope agent packages, keyed by owner
     * (`agentOwnerKey`). A session may load the ones its own owner
     * published; they are never offered to anybody else. Held by reference,
     * refilled in place on plugin reload.
     */
    ownerScopedSkills?: Map<string, Array<{ name: string; description: string; prompt: string; dir?: string }>>;
    /**
     * Deployment MCP catalog (merged `.mcp.json` map). NOT applied to
     * sessions wholesale — a session receives exactly its bound agent's
     * resolved map from `agentMcpServers` (capability-profiles Phase 1).
     */
    mcpServers?: Record<string, any>;
    /** Resolved per-agent MCP server maps, keyed by bound agent name. */
    agentMcpServers?: Record<string, Record<string, any>>;
    /**
     * Resolved base MCP map applied to EVERY session: base (default) agent
     * opt-ins plus direct worker-config servers (legacy semantics).
     */
    baseMcpServers?: Record<string, any>;
    /**
     * Catalog servers restricted with `allowedAgents` (server name → allowed
     * agent identities). Held BY REFERENCE from the worker, which clears and
     * refills it in place on every plugin reload.
     */
    mcpAllowedAgents?: Map<string, Set<string>>;
    /**
     * Deployment servers' `identityContexts` (server name → "default" and/or "user"). A server without an entry serves
     * "default" only. Held BY REFERENCE from the worker.
     */
    mcpIdentityContexts?: Map<string, Set<string>>;
    /** Deployment servers' `credentialTarget` (server name → identity token target). Held BY REFERENCE. */
    mcpCredentialTargets?: Map<string, string>;
    /** The worker's identity MCP relay, or null when user-token delegation is off. */
    identityMcpRelay?: () => IdentityMcpRelayHost | null;
    /** The owner's route for an owner-bound executor of an HTTP MCP call (the user fetch), or null when it is off. */
    mcpUserSend?: () => McpHttpGateUserSend | null;
    /**
     * Whether a named agent copy may run as you, computed by the worker now (null: the worker does not have it).
     * Without it, no named agent starts in an owner-bound tree.
     */
    runAsMeAgentEligibility?: (agent: { name: string; packageId?: string | null; identityId?: string | null }) => RunAsMeEligibility | null;
    /** Every server name the deployment defines — a package may not redefine one. Held BY REFERENCE. */
    deploymentMcpNames?: Set<string>;
    /** The trusted canonical id of a session's server (deployment "<name>", package "pkg:<packageId>/<name>"); null: no rows. */
    mcpCanonicalServerId?: (name: string, sources?: readonly CapabilitySource[], packageId?: string | null) => string | null;
    /**
     * @deprecated Use `modelProviders` instead. Kept for backwards compatibility.
     * Custom LLM provider config (BYOK). Passed to every session.
     */
    provider?: {
        type?: "openai" | "azure" | "anthropic";
        baseUrl: string;
        apiKey?: string;
        azure?: { apiVersion?: string };
    };
    /** Multi-provider model registry. Takes precedence over `provider`. */
    modelProviders?: ModelProviderRegistry;
    /** Wall-clock turn cap in ms. 0 = no cap; undefined = 20-minute default. */
    turnTimeoutMs?: number;
    /** Turn inactivity watchdog in ms. 0 = disabled; undefined = 5-minute default. */
    turnInactivityTimeoutMs?: number;
    /**
     * Stop a pooled Copilot runtime after it has served no warm session and no
     * short-lived user for this long, in ms. 0 = never; undefined = 0 here (the
     * worker resolves its own default, DEFAULT_COPILOT_CLIENT_IDLE_STOP_MS).
     */
    copilotClientIdleStopMs?: number;
    /**
     * The Linux oom_score_adj (-999 to 1000) each Copilot runtime this
     * manager starts gets (issue 441). Undefined sets none.
     */
    copilotRuntimeOomScoreAdj?: number;
}

/** Resolve every part of a bound agent using the same authorized package copy. */
function resolveBoundAgentCopy(
    workerDefaults: WorkerDefaults,
    config: SerializableSessionConfig,
    sessionOwnerKey: string | null,
): AgentCopyEntry | undefined {
    const entry = config.boundAgentName
        ? workerDefaults.agentPromptLookup?.[config.boundAgentName]
        : undefined;
    if (config.boundAgentSource === "deployment") {
        const copies = entry?.copies?.length ? entry.copies : entry ? [entry] : [];
        const deployment = copies.find(copy => !copy.packageId && copy.packageScope == null);
        if (config.boundAgentPackageId || !deployment) {
            throw new BoundAgentPackageUnavailableError(
                `deployment:${config.boundAgentName ?? ""}`,
                `The bound deployment agent "${config.boundAgentName ?? ""}" is no longer available or has a conflicting package binding.`,
            );
        }
        return deployment;
    }
    const copy = config.boundAgentPackageId
        ? pickAgentCopyByPackageIdForOwner(entry, config.boundAgentPackageId, sessionOwnerKey)
        : pickAgentCopyForOwner(entry, sessionOwnerKey);
    if (config.boundAgentPackageId && !copy) {
        throw new BoundAgentPackageUnavailableError(config.boundAgentPackageId);
    }
    return copy;
}

/** Match the SDK wire declaration, including schemas supplied through Zod. */
function toolDeclarationForFingerprint(tool: Tool<any>): Omit<Tool<unknown>, "handler"> & Record<string, unknown> {
    const parameters = tool.parameters as any;
    return {
        name: tool.name,
        description: tool.description,
        parameters: parameters != null && typeof parameters === "object" && typeof parameters.toJSONSchema === "function"
            ? parameters.toJSONSchema()
            : parameters,
        overridesBuiltInTool: tool.overridesBuiltInTool,
        onlyOverridesBuiltInTool: (tool as any).onlyOverridesBuiltInTool,
        skipPermission: tool.skipPermission,
        defer: tool.defer ?? "never",
        metadata: tool.metadata,
        isTerminal: tool.isTerminal,
        idempotent: (tool as any).idempotent,
        exposure: (tool as any).exposure,
    };
}

function declaredWorkflowGrant(tool: Tool): WorkflowToolGrant {
    const declaration = toolDeclarationForFingerprint(tool);
    return workflowToolGrant({ name: tool.name, description: tool.description,
        input_schema: declaration.parameters ?? { type: "object", properties: {} } });
}

const SHARED_WORKSPACE_SUBAGENT_CONTEXT =
    "Shared session workspace: do not switch branches, reset, or mutate git HEAD concurrently with parent.";
export const V2_SUBAGENT_RESPONSE_MAX_CHARS = 32_768;
const V2_SUBAGENT_RESPONSE_TRUNCATED_SUFFIX = "\n...[truncated by PilotSwarm v2 subagent response guard]";

function withV2LifecycleHooks(
    hooks: (SessionConfig["hooks"] & Partial<CopilotV2SessionHooks>) | undefined,
    opts: {
        onToolFailure: (payload: { toolCallId?: string; toolName: string; error: string }) => void;
        sharedWorkspace: boolean;
        maxSubagentResponseChars?: number;
        shouldBlockWorkflowAgentStop: (() => Promise<string | null>) | null;
    },
): SessionConfig["hooks"] & Partial<CopilotV2SessionHooks> {
    return {
        ...(hooks ?? {}),
        onPostToolUseFailure: async (input, invocation) => {
            opts.onToolFailure({
                ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
                toolName: input.toolName,
                error: input.error,
            });
            return await hooks?.onPostToolUseFailure?.(input, invocation);
        },
        onSubagentStart: async (input, invocation) => {
            const prev = await hooks?.onSubagentStart?.(input, invocation);
            if (!opts.sharedWorkspace) return prev;
            const merged = [prev?.additionalContext, SHARED_WORKSPACE_SUBAGENT_CONTEXT].filter(Boolean).join("\n");
            return { ...prev, additionalContext: merged };
        },
        onSubagentStop: async (input, invocation) => {
            const callerResult = await hooks?.onSubagentStop?.(input, invocation);
            if (callerResult !== undefined) return callerResult;
            const maxChars = opts.maxSubagentResponseChars;
            if (
                typeof maxChars === "number"
                && maxChars > 0
                && typeof input?.response === "string"
                && input.response.length > maxChars
            ) {
                return {
                    decision: "allow" as const,
                    modifiedResponse: input.response.slice(0, maxChars) + V2_SUBAGENT_RESPONSE_TRUNCATED_SUFFIX,
                };
            }
            return undefined;
        },
        onAgentStop: async (input, invocation) => {
            if (!input.stopHookActive && opts.shouldBlockWorkflowAgentStop) {
                const reminderReason = await opts.shouldBlockWorkflowAgentStop();
                if (reminderReason) {
                    return { decision: "block" as const, reason: reminderReason };
                }
            }
            return await hooks?.onAgentStop?.(input, invocation);
        },
    };
}

/** A workspace session's part of the binding fingerprint. */
export interface WorkspaceFingerprintPart {
    /** The attach path, which is the CLI's working directory. */
    path: string;
    adopt: WorkspaceAdopt | null;
    /** Hash of the adopted repo agents and skills; absent when none are adopted. */
    repoAgentHash?: string;
    /** Tool sandboxes can write the folder; the CLI gets other options then. */
    sandboxWritable?: boolean;
}

/**
 * The input to the binding fingerprint: what, when it changes, needs a fresh
 * CLI handle at the next turn boundary. Pure, so tests can check it (test C3
 * in docs/proposals/session-workspaces.md). The key order is part of the
 * digest. A session without a workspace gets no workspace key at all, so its
 * digest is the same as before workspaces existed.
 */
/**
 * FU-17: the only tools a session in the subtree of an agent state that limits its tools is offered (the Copilot session's
 * availableTools): the state's list, and for the state's own session complete_workflow_node; null when no state limits it.
 */
export function workflowAgentToolAllowlist(config: { workflowToolLimit?: string[]; workflowAgentChild?: boolean }): string[] | null {
    if (!Array.isArray(config.workflowToolLimit)) return null;
    return [...new Set([...config.workflowToolLimit, ...(config.workflowAgentChild === true ? [WORKFLOW_AGENT_COMPLETION_TOOL] : [])])].sort();
}

/** Names of an MCP tool that a Workflow tool limit may use: `server-tool`, `server/tool` and `mcp:server-tool`. */
function mcpToolLimitNames(server: string, tool: string): string[] {
    return [`${server}-${tool}`, `${server}/${tool}`, `mcp:${server}-${tool}`, `custom:${server}-${tool}`];
}

/**
 * The MCP part of an identity session's CLI tool list. The session holds only the servers that serve "user", so without
 * a Workflow limit every tool of those servers is offered (`mcp:*`); under a limit, only the limit's MCP entries.
 */
export function identityMcpToolAllowlist(servers: readonly string[], workflowAllowlist: readonly string[] | null): string[] {
    if (!servers.length) return [];
    if (!workflowAllowlist) return ["mcp:*"];
    return workflowAllowlist.filter(name => servers.some(server => {
        const bare = name.startsWith("mcp:") ? name.slice("mcp:".length) : name;
        return bare.startsWith(`${server}-`) || bare.startsWith(`${server}/`);
    }));
}

/** The name a session of this exact copy is bound to: a deployment copy keeps its namespace. */
function exactAgentName(agent: { name?: string | null; namespace?: string | null; packageId?: string | null }): string {
    return !agent.packageId && agent.namespace ? `${agent.namespace}:${agent.name}` : String(agent.name);
}

/**
 * The tools offered to a session bound to an agent with a tool ceiling: its platform tools (those the session would be offered
 * otherwise, or every name the ceiling lists when nothing else limits them) cut to the ceiling, plus the MCP tools of the
 * servers it keeps. The ceiling never adds a tool another limit removed.
 */
export function agentCeilingToolAllowlist(ceiling: readonly string[], platformAllowlist: readonly string[] | null,
    servers: readonly string[], workflowAllowlist: readonly string[] | null): string[] {
    const named = (name: string) => ceiling.includes(name) || ceiling.includes(`custom:${name}`)
        || (name.startsWith("custom:") && ceiling.includes(name.slice("custom:".length)));
    const platform = (platformAllowlist ?? ceiling).filter(name => !name.startsWith("mcp:") && named(name));
    return [...new Set([...platform, ...identityMcpToolAllowlist(servers, workflowAllowlist)])].sort();
}

/**
 * May an identity session call this MCP tool? Its server is kept, the server lists it, and a Workflow limit names it. The
 * runtime may report the tool as its wire name or as "<server>-<tool>"; the offered list holds wire names (the methods
 * whose rows admit the caller).
 */
export function identityMcpToolPermitted(servers: Record<string, { tools?: unknown }>, server: unknown, tool: unknown,
    workflowAllowlist: readonly string[] | null): boolean {
    if (typeof server !== "string" || typeof tool !== "string" || !Object.hasOwn(servers, server)) return false;
    const listed = servers[server]?.tools;
    if (!Array.isArray(listed)) return false;
    const wire = listed.includes("*") || listed.includes(tool) ? tool
        : tool.startsWith(`${server}-`) && listed.includes(tool.slice(server.length + 1)) ? tool.slice(server.length + 1) : null;
    if (wire === null) return false;
    return !workflowAllowlist || mcpToolLimitNames(server, wire).some(name => workflowAllowlist.includes(name));
}

/**
 * FU-17: the PilotSwarm tools (the SDK `tools`) a session under an agent state's limit is declared. The CLI's availableTools
 * cuts only its own tools and MCP tools: a tool registered through the SDK stays offered, and runs, whatever availableTools
 * says (Copilot runtime 1.0.112). So they are cut here, to the ones the allowlist names (as `name` or `custom:name`). A tool the
 * session is not declared is unknown to the CLI, so a call the model guesses anyway never reaches its handler. Every tool
 * without a limit.
 */
export function workflowLimitedSdkTools<T extends { name: string }>(tools: T[], allowlist: readonly string[] | null,
    namesOf: (name: string) => readonly string[] = (name) => [name]): T[] {
    if (!allowlist) return tools;
    const names = new Set(allowlist);
    return tools.filter(tool => listNamesTool(names, namesOf(tool.name)));
}

export function buildBindingFingerprintInput(parts: {
    capabilityFingerprint: unknown;
    baseAgentPolicy: unknown;
    v2InventoryFingerprint?: string;
    sdkSkillDirectories: unknown;
    boundAgentName: unknown;
    boundAgentSource: unknown;
    boundAgentCopy: unknown;
    mcpServers: unknown;
    /** The service period of each package server (mcpPackageServicePeriod). */
    mcpServicePeriods?: string[];
    excludedTools: unknown;
    tools: unknown;
    workspace?: WorkspaceFingerprintPart;
    /** FU-17: the tools an agent state limits this session to (workflowAgentToolAllowlist), when it does. */
    availableTools?: string[];
    /** The Workflow skill directories the CLI is given (only where Workflows are on: cliSkillDirectories), when it is. */
    workflowSkillDirectories?: string[];
    /** Active Copilot SDK backend version ("v1" | "v2"). */
    sdkVersion?: CopilotSdkVersion;
    /** SHA-256 hash of per-session GitHub token on v2 shared-runtime sessions. */
    sessionTokenHash?: string;
    /** SHA-256 hash of rendered managed instruction texts so a handle built from other text is never reused. */
    managedInstructionHash?: string;
    /** Fingerprint of a managed session's routing table: a tool can change its execution class and keep its declaration. */
    toolsSandboxRouting?: string;
}): Record<string, unknown> {
    return {
        capabilityFingerprint: parts.capabilityFingerprint,
        baseAgentPolicy: parts.baseAgentPolicy,
        ...(parts.v2InventoryFingerprint ? { v2InventoryFingerprint: parts.v2InventoryFingerprint, sdkSkillDirectories: parts.sdkSkillDirectories } : {}),
        boundAgentName: parts.boundAgentName,
        boundAgentSource: parts.boundAgentSource,
        boundAgentCopy: parts.boundAgentCopy,
        mcpServers: parts.mcpServers,
        ...(parts.mcpServicePeriods?.length ? { mcpServicePeriods: parts.mcpServicePeriods } : {}),
        excludedTools: parts.excludedTools,
        tools: parts.tools,
        ...(parts.sdkVersion ? { sdkVersion: parts.sdkVersion } : {}),
        ...(parts.sessionTokenHash ? { sessionTokenHash: parts.sessionTokenHash } : {}),
        ...(parts.managedInstructionHash ? { managedInstructionHash: parts.managedInstructionHash } : {}),
        ...(parts.toolsSandboxRouting ? { toolsSandboxRouting: parts.toolsSandboxRouting } : {}),
        ...(parts.availableTools ? { availableTools: parts.availableTools } : {}),
        // A Base V1 session's skill directories are not otherwise in its identity (V2's sdkSkillDirectories are): turning
        // Workflows on gives the CLI the Workflow skill directory, so the session needs a fresh handle.
        ...(parts.workflowSkillDirectories?.length ? { workflowSkillDirectories: parts.workflowSkillDirectories } : {}),
        ...(parts.workspace ? {
            workspace: {
                path: parts.workspace.path,
                adopt: parts.workspace.adopt,
                ...(parts.workspace.repoAgentHash ? { repoAgentHash: parts.workspace.repoAgentHash } : {}),
                ...(parts.workspace.sandboxWritable ? { sandboxWritable: true } : {}),
            },
        } : {}),
    };
}

/** One of the SDK's Workflow skill directories (WORKFLOW_SKILLS_DIR, WORKFLOW_TEST_MODE_SKILLS_DIR). */
export function isWorkflowSkillDirectory(dir: string): boolean {
    const resolved = path.resolve(dir);
    return resolved === path.resolve(WORKFLOW_SKILLS_DIR) || resolved === path.resolve(WORKFLOW_TEST_MODE_SKILLS_DIR);
}

/**
 * The skill directories a session's CLI is given. The CLI's built-in `skill` tool serves them, and its declaration lists
 * their skills (an <available_skills> block in its description; Copilot runtime 1.0.112). Every worker loads the Workflow skill
 * directories, so they reach the CLI only where Workflows are on in the session, as PilotSwarm's skills indexes list the
 * Workflow skills only there. Off, the session's paragraph names enable_workflows instead; the read-only tuner has none.
 * load_skill and search_capabilities find the Workflow skills in every session (capability sources).
 */
export function cliSkillDirectories(dirs: readonly string[], workflowContext: WorkflowContextMode): string[] {
    return workflowContext === "on" ? [...dirs] : dirs.filter(dir => !isWorkflowSkillDirectory(dir));
}

/**
 * The CLI's built-in `skill` tool takes the skill's name as `skill` (Copilot runtime 1.0.112: {"skill": string}, required).
 * PilotSwarm's load_skill takes `name`, and the Workflow guidance says "call `load_skill` with name `workflow-authoring`":
 * a model that called `skill` with `name` was refused by the CLI ('"skill": Required', a Failed row in the session). The
 * pre-tool hook runs before the CLI checks the arguments, so such a call is given its name as `skill`. A call that has
 * `skill`, any other tool's call, and a call an earlier hook denies are unchanged.
 */
export function withSkillNameArgument(hooks: SessionConfig["hooks"]): SessionConfig["hooks"] {
    return {
        ...hooks,
        onPreToolUse: async (input: any, invocation: any) => {
            const result = await hooks?.onPreToolUse?.(input, invocation);
            if (input?.toolName !== "skill" || (result as any)?.permissionDecision === "deny") return result;
            const args = (result as any)?.modifiedArgs ?? input?.toolArgs;
            if (!args || typeof args !== "object" || Array.isArray(args) || typeof args.skill === "string") return result;
            const { name, ...rest } = args as Record<string, unknown>;
            if (typeof name !== "string" || !name.trim()) return result;
            return { ...(result ?? {}), modifiedArgs: { ...rest, skill: name } };
        },
    };
}

export function bindingFingerprintDigest(input: Record<string, unknown>): string {
    return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/**
 * Session workspaces: a session that adopts repo instructions keeps them.
 *
 * The CLI puts the instruction files it finds in the working directory
 * (AGENTS.md, .github/copilot-instructions.md and the like) into its
 * `custom_instructions` section. PilotSwarm replaces that section with its
 * framework base, so those files never reach the model. For a workspace
 * session whose provider adopts instructions, the base is prepended instead,
 * and the repo's instructions follow it. Every other session is unchanged.
 */
export function keepAdoptedRepoInstructions(
    message: SystemMessageConfig | undefined,
    adoptInstructions: boolean,
): SystemMessageConfig | undefined {
    if (!adoptInstructions || !message || typeof message !== "object" || (message as any).mode !== "customize") return message;
    const sections = (message as any).sections;
    const custom = sections?.custom_instructions;
    if (!custom || custom.action !== "replace") return message;
    return {
        ...(message as any),
        sections: { ...sections, custom_instructions: { ...custom, action: "prepend" } },
    } as SystemMessageConfig;
}

/**
 * Section 4.11: the person's own instruction files, read from their folder
 * when it is an extra folder, go after PilotSwarm's base instructions. In
 * prepend mode the repo's instructions (read by the CLI) follow them.
 */
/**
 * Section 4.11: the base prompt's "Local Filesystem Is Ephemeral" is true for
 * the worker's own disk, not for workspace folders, which are on durable
 * storage every worker mounts. A session with folders in this turn gets this
 * section after PilotSwarm's base instructions. The text never changes, so
 * the prompt cache holds; the CLI's environment block lists the paths.
 */
export const DURABLE_FOLDERS_NOTE = [
    "## Your folders are durable",
    "This session works in folders on durable storage: the current working directory and the additional "
        + "directories listed in the environment section. Files there survive turns, moves to other workers and "
        + "restarts. For these folders this replaces \"Local Filesystem Is Ephemeral\": save work there when the user "
        + "wants it kept, and say where you saved it. Every other path on this machine (/tmp, $HOME) is still scratch. "
        + "Other people's sessions may be able to read these folders: never put secrets in them. "
        + "get_session_workspace names each folder.",
].join("\n\n");

/** Section 4.11: add DURABLE_FOLDERS_NOTE when the turn has folders; otherwise the message is unchanged. */
export function withDurableFoldersNote(message: SystemMessageConfig | undefined, hasFolders: boolean): SystemMessageConfig | undefined {
    if (!hasFolders || !message || typeof message !== "object") return message;
    if ((message as any).mode === "customize") {
        const sections = (message as any).sections ?? {};
        const custom = sections.custom_instructions;
        if (!custom) return message;
        return {
            ...(message as any),
            sections: { ...sections, custom_instructions: { ...custom, content: `${custom.content ?? ""}\n\n${DURABLE_FOLDERS_NOTE}` } },
        } as SystemMessageConfig;
    }
    if (typeof (message as any).content === "string") return { ...(message as any), content: `${(message as any).content}\n\n${DURABLE_FOLDERS_NOTE}` } as SystemMessageConfig;
    return message;
}

/** The tool that changes files, in each family of the Copilot CLI's built-in tools. */
const EDIT_TOOL_OF_FAMILY: Readonly<Record<ToolsSandboxToolFamily, string>> = { standard: "edit", codex: "apply_patch" };
/** A list of a session's built-in tools without one of these is not a real one. */
const EDIT_AND_SEARCH_TOOLS: ReadonlySet<string> = new Set(["edit", "create", "grep", "apply_patch", "rg"]);

/** Said to an agent whose prompt holds a skill with files, in a session with a sandbox. */
const PRELOADED_SKILL_FILES_IN_SANDBOX = "A skill above that names files of its own (scripts, references) has them on another machine. "
    + "Call load_skill with the name of the skill before you use such a file: it copies them into your sandbox and answers the folder.";

const MANAGED_FILE_AND_SEARCH_TOOL_NAMES = new Set<string>([
    "view",
    "edit",
    "create",
    "apply_patch",
    "git_apply_patch",
    "str_replace_editor",
    "glob",
    "grep",
    "rg",
    "semantic_code_search",
    "search_code_subagent",
]);

function formatManagedWindowsSandboxHint(admittedNames: ReadonlySet<string>): string {
    const editTool = admittedNames.has("edit")
        ? "the edit tool"
        : (admittedNames.has("apply_patch")
            ? "the apply_patch tool"
            : (admittedNames.has("str_replace_editor")
                ? "the str_replace_editor tool"
                : (admittedNames.has("git_apply_patch")
                    ? "the git_apply_patch tool"
                    : null)));
    const crlfGuidance = editTool
        ? `Set-Content and Out-File write CRLF; to keep a file's line endings, use ${editTool} or write with -NoNewline and explicit \\n.`
        : "Set-Content and Out-File write CRLF; to keep a file's line endings, write with -NoNewline and explicit \\n.";
    return `The tool sandbox runs Windows: use PowerShell 7 for shell commands, and map workspace paths with C: and backslashes (for example /ws/git/x is C:\\ws\\git\\x). To return a program's exit code, end the command with \`exit $LASTEXITCODE\`. ${crlfGuidance}`;
}

/**
 * Stable one-line prompt note appended for managed Windows ToolsSandbox
 * sessions (carried via `executorCapabilities.sandboxOs`, never a profile key).
 * Base form omits any edit-tool clause; `formatManagedBuiltInToolHint` adds
 * the admitted file-edit tool dynamically (`the edit tool` or `the apply_patch tool`)
 * when an edit-capable tool is admitted.
 */
export const MANAGED_WINDOWS_SANDBOX_HINT = formatManagedWindowsSandboxHint(new Set());

/**
 * Format a concise file/search built-in tool hint naming the exact file and
 * search built-in tools offered by a managed sandbox session so models do not
 * try CLI-prompted file/search tool names outside this session's tool family,
 * without forbidding other offered tools such as artifacts, bash, or sub-agents.
 * When `opts.sandboxOs === "windows"`, includes a stable one-line Windows
 * sandbox note naming PowerShell 7, `C:\` workspace paths, and the admitted
 * file-edit tool (`edit` or `apply_patch`).
 * Returns null when no file/search built-ins are admitted and the sandbox is not Windows.
 */
export function formatManagedBuiltInToolHint(
    admittedBuiltInNames: Iterable<string>,
    opts?: { readonly sandboxOs?: "linux" | "windows" },
): string | null {
    const admittedSet = new Set(admittedBuiltInNames);
    const names = [...admittedSet]
        .filter((name) => MANAGED_FILE_AND_SEARCH_TOOL_NAMES.has(name))
        .sort();
    const isWindows = opts?.sandboxOs === "windows";
    const fileHint = names.length > 0
        ? (() => {
            const ignoredExamples = ["apply_patch", "rg"].filter((name) => !names.includes(name));
            const exampleClause = ignoredExamples.length > 0
                ? ` (for example ${ignoredExamples.join(" or ")})`
                : "";
            return `For files and search, use the tools offered here (${names.join(", ")}); ignore other built-in file or search tool names that instructions mention${exampleClause}. All other offered tools work as usual.`;
        })()
        : null;
    if (isWindows) {
        const windowsHint = formatManagedWindowsSandboxHint(admittedSet);
        return fileHint ? `${fileHint} ${windowsHint}` : windowsHint;
    }
    return fileHint;
}

/**
 * Prompt note about background commands in a managed sandbox session. The CLI on the Worker does not know a command that
 * runs in the sandbox, so it sends no notification when one ends and does not keep the turn open for it, although its own
 * prompt and tool descriptions promise both. `offeredNames` are the tools that the session offers. Null when the profile
 * has no background support or the session cannot read a background command.
 *
 * The CLI also leaves its own guide for bash out of the prompt when the tool runs elsewhere. So the note says how to start
 * and stop a server, and which commands the tool refuses. Not for a sub-agent: it cannot use mode "async".
 */
export function formatManagedBackgroundCommandHint(
    offeredNames: Iterable<string>,
    opts?: { readonly supportsBackground?: boolean; readonly noFolders?: boolean; readonly subAgent?: boolean },
): string | null {
    const offered = new Set(offeredNames);
    // Without a folder nothing outlives the sandbox, so the agent stays with the command.
    if (opts?.noFolders) offered.delete("wait");
    const read = ["read_bash", "read_powershell"].find((name) => offered.has(name));
    if (opts?.supportsBackground !== true || !read) return null;
    // The read tools of the Copilot CLI take at most 600 seconds, and the turn has its own limit, so a long job needs the
    // durable wait. A running job keeps the sandbox up. After its end an idle sandbox can stop, and its shells end with it.
    const longer = offered.has("wait")
        ? `Use the wait tool only when one ${read} call is not long enough, and only for a command that writes such a file. `
        : `Then call ${read} again until it ends. `;
    const servers = !opts.subAgent && offered.has("bash") && offered.has("stop_bash")
        ? "Start a server with mode \"async\", not with &, and stop it with stop_bash: pkill, killall and kill with a variable are refused. "
        : "";
    return servers
        + "Background commands in this session work differently from what other instructions and tool descriptions say: "
        + "you get no notification when one ends, and your turn does not wait for it. "
        + `To wait for a result, call ${read} with a long delay (up to 600 seconds); it returns as soon as the command ends. `
        + (opts.noFolders
            ? "The sandbox can stop soon after the command ends, and then its output and all files are lost, because this session has no folder. "
                + "Read the output before you end your turn, and put what is needed later in your answer or save it with write_artifact and content. "
            : "Always start a command that can take more than 10 minutes, or whose result can be needed after this turn, so that it "
                + "writes its output and its exit code to a new file in your working folder, not in a temporary or session folder: "
                + "the sandbox can stop soon after the command ends, and output that you have not read is then lost. ")
        + longer
        + `Do not end your turn while the user still expects the result: nothing wakes you later${offered.has("wait") ? " unless you use the wait tool" : ""}. `
        + "If the user only wants the command started, "
        + "say that it is running and that you will not report its end on your own: they can ask you for the result later.";
}

/** Prompt note for a session with its own sandbox that can change its folders: what ends, while the agent can still save it. */
const SANDBOX_RESTART_NOTE = "If you change the folders of this session with set_session_workspace, also an extra folder, "
    + "end your turn after it. The sandbox then restarts with the new folders: running programs end and /tmp is empty.";
export const SANDBOX_NEW_FOLDERS_NOTE = `${SANDBOX_RESTART_NOTE} Before the change, copy what you still need from there to one of your folders.`;

/** Prompt note for a session without folders: where its commands start, and that nothing there stays. */
export const SANDBOX_NO_FOLDERS_NOTE = "This session has no folders. Its commands start in an empty, temporary folder of the sandbox. "
    + "Run pwd to see its path, also when other instructions name another working directory. "
    + "Everything in it is lost when the sandbox stops, which can happen soon after your last command. "
    + "Put what is needed later in your answer, or save it with write_artifact and content.";

/** The skills index of a sandboxed session for the skills in its folders. The words are those of the other indexes. */
const FOLDER_SKILLS_INDEX_HEAD = "## Skills in your folders, available on demand\n\n"
    + "They come from your user's folder, the folder of this sandbox in it, the repository, or a file that you loaded. Call `load_skill(name)` when a task matches one; "
    + "the full instructions come back as the tool result. Load a skill once per session, before the work it covers.";

/**
 * Prompt note about the folders of a sandbox in which the agent can write only a part, such as the person's home folder.
 * `paths` gives each folder's path. Null when there is no such folder.
 */
export function formatManagedFoldersHint(
    folders: readonly { readonly name: string; readonly readOnly: boolean; readonly writableSubfolder?: string }[],
    paths: Readonly<Record<string, string>>,
    /** What the session loads from there by itself. */
    loads: { readonly skills?: boolean; readonly agents?: boolean } = { skills: true, agents: true },
): string | null {
    const shown = folders.filter((folder) => folder.readOnly && paths[folder.name]);
    const parts = shown.flatMap((folder) => folder.writableSubfolder ? [{ folder: paths[folder.name], write: path.join(paths[folder.name], folder.writableSubfolder) }] : []);
    if (parts.length === 0) return null;
    const others = shown.filter((folder) => !folder.writableSubfolder).map((folder) => paths[folder.name]);
    const kinds = [...(loads.skills ? ["a skill"] : []), ...(loads.agents ? ["an agent"] : [])].join(" or ");
    const loadedFrom = (write: string) => {
        if (!kinds) return "";
        const places = [
            ...(loads.skills ? [`skills in ${path.join(write, ".github/skills/<name>/SKILL.md")} (it must start with the head --- name, description ---)`] : []),
            ...(loads.agents ? [`agents in ${path.join(write, ".github/agents/<name>.agent.md")}`] : []),
        ];
        return `When your user wants ${kinds} for later sessions, write it there: ${places.join(", ")}. `
            + "Every session of your user with this kind of sandbox loads them from its next turn on. You may also change the ones that are there. ";
    };
    return [
        ...parts.map(({ folder, write }) => `You can read all of your user's own folder ${folder}. In it, you can write only in ${write}. `
            + `Save files there, also when other instructions tell you to save them elsewhere in ${folder}. `
            + `Files there stay after the sandbox stops, and your user's other sessions can read them. ${loadedFrom(write)}`
            + `Only your user can change the rest of ${folder}, for example in the Workspace tab of the portal. If they ask you for such a change, `
            + `${kinds && `or for ${kinds} in all their sessions, `}tell them to do it in that tab, and give them the path and the text.`),
        ...(others.length > 0 ? [`You can only read ${others.join(", ")}.`] : []),
    ].join(" ");
}

/**
 * Prompt note that names the tools and MCP servers of the agent that this sandbox does not have. The agent's own
 * instructions can ask for them, so without the note the agent looks for a tool that the session never offers.
 * Null when the sandbox has everything.
 */
export function formatManagedMissingToolsHint(missing: {
    readonly tools: readonly MissingAgentTool[];
    readonly mcpServers: readonly string[];
}): string | null {
    const list = (names: readonly string[]) => [...new Set(names)].sort().join(", ");
    const toolsWith = (reason: MissingAgentTool["reason"]) => missing.tools.filter((tool) => tool.reason === reason).map(({ name }) => name);
    const wrong = toolsWith("wrong_definition");
    const lists = ([["Missing tools", toolsWith("absent")], ["Missing MCP servers", missing.mcpServers],
        ["Tools with a wrong definition in the sandbox", wrong]] as const)
        .filter(([, names]) => names.length > 0)
        .map(([label, names]) => `${label}: ${list(names)}.`);
    if (lists.length === 0) return null;
    // A Worker session starts the same MCP servers, and it has the tools that this worker has. Nothing is known about the rest.
    const onWorker = list([...missing.tools.filter((tool) => tool.onWorker).map(({ name }) => name), ...missing.mcpServers]);
    return "This session runs its tools in a sandbox that does not have everything your other instructions mention. "
        + `${lists.join(" ")} `
        + "Do not call them, search for them or rebuild them with shell commands. If the user's request needs one of them, "
        + "say so at the start of your first answer, then do the part that works without it. "
        + (wrong.length > 0 ? "Only an administrator can correct a wrong definition: say that too. " : "")
        + (onWorker ? `A new session with its tools on the Worker has: ${onWorker}. Do not say this about any other tool.`
            : "Do not say that a session with its tools on the Worker has them: this is not known.");
}

/**
 * Fail-closed fallback handler for managed built-in override declarations when
 * no active ToolsSandbox dispatcher wraps them.
 */
export function createManagedBuiltInOverrideHandler(toolName: string): () => Promise<never> {
    return async () => {
        throw new ToolsSandboxError({
            code: "FORBIDDEN",
            retryable: false,
            message: `Managed built-in tool "${toolName}" requires an active ToolsSandbox dispatcher and cannot execute on the Worker.`,
        });
    };
}

/**
 * Format operator-written profile notes from the pinned sandbox profile snapshot
 * for managed sessions. Returns null when no non-empty notes exist.
 */
export function formatManagedSandboxProfileInstructions(
    agentInstructions: string | null | undefined,
): string | null {
    if (typeof agentInstructions !== "string" || agentInstructions.includes("\u0000")) {
        return null;
    }
    const trimmed = agentInstructions.trim();
    if (trimmed.length === 0) return null;
    return `Sandbox notes from the operator for this sandbox profile:\n${trimmed}`;
}

/**
 * Pure read-side fallback for a managed sandbox whose row has no
 * `profile_snapshot` yet (e.g. a brand-new Dedicated sandbox before its first
 * allocation mint). Reads strictly from the profile list already fetched during
 * this same session open (zero extra provider I/O, zero cache mutation) and
 * requires an exact match on `providerId`, `profileId`, `profileRevision`, and
 * `available !== false`, validated through `validateToolsSandboxProfile`.
 */
function resolveUnpinnedManagedProfile(
    binding: Pick<ToolsSandboxSessionBindingView, "providerId" | "profileId" | "profileRevision" | "profileSnapshot"> | null | undefined,
    listedProfiles: ToolsSandboxOpenListedProfiles | null | undefined,
): ReturnType<typeof validateToolsSandboxProfile> | null {
    if (!binding || binding.profileSnapshot) return null;
    const { providerId, profileId, profileRevision } = binding;
    if (!providerId || !profileId || !profileRevision) return null;
    if (!listedProfiles || listedProfiles.providerId !== providerId || !Array.isArray(listedProfiles.profiles)) {
        return null;
    }
    const match = listedProfiles.profiles.find((p) =>
        Boolean(p)
        && typeof p === "object"
        && p.profileId === profileId
        && p.revision === profileRevision
        && p.available !== false);
    if (!match) return null;
    try {
        return validateToolsSandboxProfile(match);
    } catch {
        return null;
    }
}

/** The operator's notes of that profile (resolveUnpinnedManagedProfile). */
export function resolveUnpinnedManagedProfileInstructions(
    ...args: Parameters<typeof resolveUnpinnedManagedProfile>
): string | null {
    return resolveUnpinnedManagedProfile(...args)?.agentInstructions ?? null;
}

/**
 * Append the managed sandbox offered file/search tool hint sentence, the notes
 * about missing tools (`opts.missingTools`) and background commands (`opts.background`) and any operator-written
 * profile notes from the pinned snapshot to a managed
 * session's system message across append, replace, customize, and undefined modes.
 * Never called for Worker ({ kind: "null" }) sessions.
 */
/**
 * Compose the CLI `excludedTools` list for a managed ToolsSandbox session.
 * Linux sessions keep the exact base `MANAGED_KNOWN_BUILT_IN_TOOL_NAMES` set
 * (never adding Windows-only `list_powershell` / `write_powershell`), while
 * Windows sessions also exclude `WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES`.
 */
export function composeManagedCliExcludedTools(opts: {
    readonly nativeEnabled: boolean;
    readonly configExcludedTools?: readonly string[];
    readonly routingTable: Pick<ToolsSandboxRoutingTable, "sandboxOs" | "excludedBuiltInTools" | "admittedManagedBuiltIns">;
    readonly managedNativeTasksAdmitted: boolean;
    readonly managedRuntimeBuiltInNames: Iterable<string>;
    readonly workflowDefinitionMcpFilters?: readonly string[];
}): string[] {
    return [...new Set([
        ...(opts.nativeEnabled ? NATIVE_EXCLUDED_TOOLS : ["task", ...UNADOPTED_RUNTIME_TOOLS]),
        ...(opts.configExcludedTools ?? []),
        // For managed sessions, exclude EVERY known/offered native built-in not admitted to the sandbox
        // (and exclude `task` when no native task has admitted tools).
        ...opts.routingTable.excludedBuiltInTools,
        // Block native CLI built-ins by source prefix (`builtin:*` when native tasks are
        // not admitted, or `builtin:<name>` for every known/offered/admitted built-in other than
        // `task` when native tasks are admitted). Source-qualified `builtin:` exclusions leave
        // `custom:<name>` sandbox overrides untouched while blocking native alias partners
        // (such as `builtin:rg` when `custom:grep` is admitted) on both parent and sub-agents
        // across Copilot SDK v1 and v2.
        ...(!opts.managedNativeTasksAdmitted
            ? ["builtin:*"]
            : [...new Set([
                ...MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
                ...(opts.routingTable.sandboxOs === "windows" ? WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES : []),
                ...opts.managedRuntimeBuiltInNames,
                ...opts.routingTable.excludedBuiltInTools,
                ...opts.routingTable.admittedManagedBuiltIns.map((t) => t.name),
            ])].filter((n) => n !== "task").map((n) => `builtin:${n}`)),
        ...(!opts.managedNativeTasksAdmitted ? ["task"] : []),
        ...(opts.workflowDefinitionMcpFilters ?? []),
    ])];
}

interface ManagedPromptNoteOptions {
    readonly sandboxOs?: "linux" | "windows";
    readonly background?: string | null;
    readonly missingTools?: string | null;
    readonly folders?: string | null;
    readonly newFolders?: string | null;
    readonly skills?: string | null;
}

export function withManagedBuiltInToolHint(
    message: SystemMessageConfig | undefined,
    admittedBuiltInNames: Iterable<string>,
    profileAgentInstructionsOrOpts?: string | null | ManagedPromptNoteOptions,
    opts?: ManagedPromptNoteOptions,
): SystemMessageConfig | undefined {
    const profileAgentInstructions = typeof profileAgentInstructionsOrOpts === "string" || profileAgentInstructionsOrOpts == null
        ? profileAgentInstructionsOrOpts
        : undefined;
    const hintOpts = profileAgentInstructionsOrOpts && typeof profileAgentInstructionsOrOpts === "object"
        ? profileAgentInstructionsOrOpts
        : opts;
    const toolHint = formatManagedBuiltInToolHint(admittedBuiltInNames, hintOpts);
    const profileNotes = formatManagedSandboxProfileInstructions(profileAgentInstructions);
    const blocks = [toolHint, hintOpts?.missingTools, hintOpts?.folders, hintOpts?.newFolders, hintOpts?.background, hintOpts?.skills, profileNotes].filter((block): block is string => Boolean(block));
    if (blocks.length === 0) return message;
    const hint = blocks.join("\n\n");
    if (!message || typeof message !== "object") {
        return { mode: "append", content: hint } as SystemMessageConfig;
    }
    if ((message as any).mode === "customize") {
        const sections = (message as any).sections ?? {};
        const custom = sections.custom_instructions;
        return {
            ...(message as any),
            sections: {
                ...sections,
                custom_instructions: {
                    ...(custom ?? { action: "append" }),
                    content: custom?.content ? `${custom.content}\n\n${hint}` : hint,
                },
            },
        } as SystemMessageConfig;
    }
    if (typeof (message as any).content === "string") {
        return {
            ...(message as any),
            content: (message as any).content ? `${(message as any).content}\n\n${hint}` : hint,
        } as SystemMessageConfig;
    }
    return message;
}

/** d4m6: Single authoritative predicate deciding whether a session config belongs to a managed ToolsSandbox. */
export function isManagedToolsSandboxSession(
    config: Pick<ManagedSessionConfig, "isManagedToolsSandbox" | "toolsSandboxManaged"> | null | undefined,
): boolean {
    return config?.isManagedToolsSandbox === true || Boolean(config?.toolsSandboxManaged);
}

type AdoptedInstructionEntry = { file: string; content: string; applyTo?: string };

/**
 * Inject confined-read repository instructions into the system message for managed sessions.
 * For `.github/instructions/*.instructions.md` files with `applyTo` frontmatter, preserves the `applyTo`
 * glob scope in the section heading so the model applies scoped rules without the worker CLI opening files
 * from a sandbox-writable folder (d4m7). Reports dropped instructions via `onDropped` when customize mode
 * has no `custom_instructions` section.
 */
export function withManagedRepoInstructions(
    message: SystemMessageConfig | undefined,
    texts: AdoptedInstructionEntry[],
    folder: string | undefined,
    onDropped?: (dropped: AdoptedInstructionEntry[], reason: string) => void,
): SystemMessageConfig | undefined {
    const usable = texts.filter((text) => text.content.trim());
    if (usable.length === 0 || !message || typeof message !== "object") return message;
    const body = [
        `# Repository instructions`,
        `From ${folder ?? "the workspace"}.`,
        ...usable.map((text) => `## ${text.file}${text.applyTo ? ` (applyTo: ${text.applyTo})` : ""}\n\n${text.content.trim()}`),
    ].join("\n\n");
    if ((message as any).mode === "customize") {
        const sections = (message as any).sections ?? {};
        const custom = sections.custom_instructions;
        if (!custom) {
            onDropped?.(usable, "system message customize mode has no custom_instructions section");
            return message;
        }
        return {
            ...(message as any),
            sections: { ...sections, custom_instructions: { ...custom, content: `${custom.content ?? ""}\n\n${body}` } },
        } as SystemMessageConfig;
    }
    if (typeof (message as any).content === "string") return { ...(message as any), content: `${(message as any).content}\n\n${body}` } as SystemMessageConfig;
    return message;
}

export function withPersonalInstructions(
    message: SystemMessageConfig | undefined,
    texts: AdoptedInstructionEntry[],
    folder: string | undefined,
    onDropped?: (dropped: AdoptedInstructionEntry[], reason: string) => void,
): SystemMessageConfig | undefined {
    const usable = texts.filter((text) => text.content.trim());
    if (usable.length === 0 || !message || typeof message !== "object") return message;
    const body = [
        `# Your own instructions`,
        `From your folder ${folder ?? ""}. Follow them unless the task or the repo's instructions say otherwise.`,
        ...usable.map((text) => `## ${text.file}${text.applyTo ? ` (applyTo: ${text.applyTo})` : ""}\n\n${text.content.trim()}`),
    ].join("\n\n");
    if ((message as any).mode === "customize") {
        const sections = (message as any).sections ?? {};
        const custom = sections.custom_instructions;
        if (!custom) {
            onDropped?.(usable, "system message customize mode has no custom_instructions section");
            return message;
        }
        return {
            ...(message as any),
            sections: { ...sections, custom_instructions: { ...custom, content: `${custom.content ?? ""}\n\n${body}` } },
        } as SystemMessageConfig;
    }
    if (typeof (message as any).content === "string") return { ...(message as any), content: `${(message as any).content}\n\n${body}` } as SystemMessageConfig;
    return message;
}

/**
 * Session workspaces: once set_session_workspace is accepted, the turn is
 * ending, but the turn ends only when the model yields. Some models keep
 * calling tools; this hook refuses every further native tool call in that
 * turn (docs/proposals/session-workspaces.md 4.3, step 3). Installed only
 * for sessions that have the workspace tools.
 *
 * The CLI runs the pre-tool hooks of every call in a model message before
 * any handler. So the hook itself notes a set_session_workspace call when
 * it sees one, and refuses the calls after it in the same message; the
 * handler drops the mark if it refuses the change (review R3). A call
 * listed before set_session_workspace still runs, in the old folder, as
 * the model asked.
 */
export function withWorkspaceChangeDeny(
    hooks: SessionConfig["hooks"],
    change: { state: () => "none" | "requested" | "accepted"; noteRequested: () => void; extraFoldersToo?: boolean } | null,
): SessionConfig["hooks"] {
    if (!change) return hooks;
    return {
        ...hooks,
        onPreToolUse: async (input: any, invocation: any) => {
            const state = change.state();
            if (state === "accepted") {
                return {
                    permissionDecision: "deny" as const,
                    permissionDecisionReason: "The working directory is changing. This turn is ending. Stop; continue in the next turn.",
                };
            }
            if (state === "requested") {
                return {
                    permissionDecision: "deny" as const,
                    permissionDecisionReason: "set_session_workspace, called earlier in this message, has not answered yet. "
                        + "Wait for its answer; if it refuses the change, call this tool again.",
                };
            }
            const result = await hooks?.onPreToolUse?.(input, invocation);
            // Only a change of the working folder ends the turn. A call that
            // changes extra folders only does not, so the calls after it run.
            // In a sandbox it does too: the pod does not have them yet.
            if (input?.toolName === "set_session_workspace" && (result as any)?.permissionDecision !== "deny"
                && (change.extraFoldersToo || callChangesWorkingFolder(input?.toolArgs))) {
                change.noteRequested();
            }
            return result;
        },
    };
}

/** What a tool call of a Workflow agent step's turn hears after the step's result is recorded (withWorkflowVisitDeny). */
export const WORKFLOW_VISIT_DECIDED_DENIAL = "The result of this workflow step is recorded, so this cycle is over and no more tools run in "
    + "this turn. Write a short final reply and stop.";

/**
 * Issue I1: once a Workflow agent step's turn has reported its result (complete_workflow_node), the turn is not stopped; it
 * goes on to write its reply, so that its snapshot is committed. The Workflow tools and the wrapped user tools already
 * refuse then; this hook refuses every other call too (the CLI's own tools: shell, file edits, sub-agents), so the turn only
 * finishes its reply and the next visit's prompt, which waits behind it, is not held up. Installed only for the session of a
 * Workflow agent step (`decided` null otherwise). A call made in the same model message as the report is not refused: the
 * CLI runs the pre-tool hooks of a message's calls before any handler.
 */
export function withWorkflowVisitDeny(hooks: SessionConfig["hooks"], decided: (() => boolean) | null): SessionConfig["hooks"] {
    if (!decided) return hooks;
    return {
        ...hooks,
        onPreToolUse: async (input: any, invocation: any) => {
            if (decided()) return { permissionDecision: "deny" as const, permissionDecisionReason: WORKFLOW_VISIT_DECIDED_DENIAL };
            return hooks?.onPreToolUse?.(input, invocation);
        },
    };
}

/**
 * WO-TOOL-DECL gaps 4 and 5: the identity check of the calls PilotSwarm holds no handler for, on every call. The CLI runs
 * its built-ins (bash, view, edit, ...) and MCP tools itself, so guardToolIdentityHandlers never sees them, and an
 * approve-for-session decision means the permission handler is not asked again. Outermost around the session's hooks, so
 * a parent's and a native task's calls both pass here before anything else: a refused call reaches no other hook.
 * - onPreToolUse: a CLI built-in on its "builtin:<name>" row, an MCP method ("<server>-<tool>") on its exact (canonical
 *   server, wire name) row, matched against the session's trusted servers with no prefix tie-break
 *   (toolIdentityHookDecision); a refusal is a deny with "<code>: <message>". Any other tool is PilotSwarm's or the
 *   deployment's, checked by its handler guard, and goes on to the inner hooks.
 * - onPreMcpToolCall: the reported server must be one of the session's servers, and its (server, method) pair is decided
 *   on its current row (mcpPreCallDecision); a refusal throws an Error whose message starts with the code.
 * The caller is the root session's trusted identity (resolveCaller), never the call's own session id; one that cannot
 * be established refuses both kinds with IDENTITY_LOOKUP_UNAVAILABLE. An MCP method without a row is MCP_TOOL_UNDECLARED
 * for every caller.
 */
export function withToolIdentityDeny(
    hooks: SessionConfig["hooks"],
    opts: {
        resolveCaller: () => Promise<string | null>;
        /** The session's trusted MCP servers: CLI server name → canonical server id (null: no rows can apply). */
        mcpServers: McpSessionServers;
        /** The session's own handler-held tools: never bound to an MCP server's row, whatever their name. */
        sessionToolNames?: readonly string[];
    },
): SessionConfig["hooks"] {
    const caller = async (): Promise<string | null> => {
        try { return (await opts.resolveCaller()) ?? null; } catch { return null; }
    };
    const inner = hooks as any;
    return {
        ...hooks,
        onPreToolUse: async (input: any, invocation: any) => {
            const decision = toolIdentityHookDecision({
                toolName: input?.toolName, mcpServers: opts.mcpServers,
                sessionToolNames: opts.sessionToolNames, callerIdentityId: await caller(),
            });
            if (decision && !decision.ok) {
                return { permissionDecision: "deny" as const, permissionDecisionReason: `${decision.code}: ${decision.message}` };
            }
            return inner?.onPreToolUse?.(input, invocation);
        },
        onPreMcpToolCall: async (input: any, invocation: any) => {
            const decision = mcpPreCallDecision({
                serverName: input?.serverName, toolName: input?.toolName, mcpServers: opts.mcpServers, callerIdentityId: await caller(),
            });
            if (!decision.ok) throw new Error(`${decision.code}: ${decision.message}`);
            return inner?.onPreMcpToolCall?.(input, invocation);
        },
    } as SessionConfig["hooks"];
}

/**
 * Session workspaces (section 4.10): one folder attached on this worker for a
 * session and not released yet. The working folder has no `attachment`.
 */
export interface HeldWorkspaceFolder {
    root: string;
    folder?: string;
    attachment?: string;
    rootSessionId: string;
    revision: number;
    turnIndex: number;
}

const heldKey = (folder: { root: string; folder?: string }) => `${folder.root}\0${folder.folder ?? ""}`;

/** The folders a turn's attach holds on this worker: the working folder and each extra folder attached. */
export function attachedWorkspaceFolders(config: Pick<ManagedSessionConfig, "workspace" | "workspaceAttach">): HeldWorkspaceFolder[] {
    const attach = config.workspaceAttach;
    const workspace = config.workspace;
    if (!attach || (!workspace && !attach.managedSandboxPinned)) return [];
    const base = { rootSessionId: attach.rootSessionId ?? "", revision: attach.revision ?? 1, turnIndex: attach.turnIndex ?? 0 };
    const workRoot = workspace ? workspace.root : attach.root;
    const workFolder = workspace ? workspace.folder : attach.workingFolder;
    return [
        { root: workRoot, ...(workFolder ? { folder: workFolder } : {}), ...base },
        ...(attach.extras ?? []).map((extra) => ({
            root: extra.root, ...(extra.folder ? { folder: extra.folder } : {}), attachment: extra.name, ...base,
        })),
    ];
}

/** A held folder as the provider's release request. */
function folderReleaseRequest(
    sessionId: string,
    folder: HeldWorkspaceFolder,
    opts: { reason: string; workerNodeId: string; revision?: number; turnIndex?: number; rootSessionId?: string },
): import("./types.js").WorkspaceReleaseRequest {
    return {
        sessionId,
        rootSessionId: opts.rootSessionId ?? (folder.rootSessionId || sessionId),
        workspace: { schema: 1, root: folder.root, ...(folder.folder ? { folder: folder.folder } : {}) },
        ...(folder.attachment ? { attachment: folder.attachment } : {}),
        revision: opts.revision ?? folder.revision,
        workerNodeId: opts.workerNodeId,
        turnIndex: opts.turnIndex ?? folder.turnIndex,
        // Why, so the provider can tell a session that ended from one that
        // only left this worker.
        reason: workspaceReleaseReason(opts.reason),
    };
}

/**
 * Session workspaces: the CLI process pool key gains the root, so a hung
 * mount freezes only the processes that serve that root. Tokens never hold
 * a NUL, so the separator cannot occur inside one.
 */
const WORKSPACE_ROOT_CLIENT_SEPARATOR = "\0workspace-root:";
/** A session's owner has no GitHub Copilot key (the web API answers 400); also the turn-start refusal for a worker with none. */
const GHCP_KEY_MISSING = "GHCP_KEY_MISSING";
/**
 * Pool-key part for a provider type's Copilot integration id
 * (ModelProviderConfig.copilotIntegrationId). A client with one is its own
 * runtime process, started with GITHUB_COPILOT_INTEGRATION_ID, so sessions of
 * other types never share it. Sits between the token and the workspace root.
 */
const COPILOT_INTEGRATION_CLIENT_SEPARATOR = "\0copilot-integration:";
/**
 * Pool-key part for the catalog type that set the integration id. It follows
 * the id part, so two types that name the same id still get two runtimes,
 * while every instance of one type shares its type's runtime.
 */
const COPILOT_INTEGRATION_TYPE_CLIENT_SEPARATOR = "\0copilot-type:";

/** How long a one-shot activity (title, distillation) waits for the session's owner before using the cluster setting. */
const ACTIVITY_OWNER_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Session workspaces: how long a release may spend cancelling tasks and
 * disconnecting before the worker stops waiting for the CLI (review R9). A
 * CLI frozen by a hung mount never answers. The orchestration stops waiting
 * after 10 s; the worker keeps trying a little longer, since a slow cancel
 * that finishes still stops the shells.
 */
export const WORKSPACE_RELEASE_DEADLINE_MS = 20_000;

/** Bound on the task cancel a V4 Stop runs before it waits for the turn to unwind (and the one a Workflow report runs). */
export const STOP_TASK_CANCEL_DEADLINE_MS = 1_500;

/** How many sessions an eviction sweep tears down at once. */
const EVICTION_SWEEP_CONCURRENCY = 8;

/** The longest delay setTimeout honours (2^31 - 1 ms). */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Bound on the disconnect of a session whose turn a Stop settled by force (issue I1, review R3-3). */
const FORCED_STOP_DESTROY_DEADLINE_MS = 5_000;

export function withWorkspaceDeadline<T>(work: Promise<T>, what: string, ms = WORKSPACE_RELEASE_DEADLINE_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
        (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([work, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * cancelBackgroundTasks under the caller's own wait of `ms`: the call gets the same deadline, so it lists, cancels and
 * kills nothing after the caller gives up. Each round waits at most half the budget for its cancels, which leaves a
 * cancel that never answers time for the kill after it.
 */
export function cancelBackgroundTasksWithin(
    managed: Pick<ManagedSession, "cancelBackgroundTasks">,
    what: string,
    ms: number = WORKSPACE_RELEASE_DEADLINE_MS,
    options: Omit<NonNullable<Parameters<ManagedSession["cancelBackgroundTasks"]>[0]>, "deadline"> = {},
): Promise<number> {
    const deadline = Date.now() + ms;
    const cancelWaitMs = Math.min(options.cancelWaitMs ?? TASK_CANCEL_WAIT_MS, Math.floor(ms / 2));
    return withWorkspaceDeadline(managed.cancelBackgroundTasks({ ...options, cancelWaitMs, deadline }), what, ms);
}

function buildEffectivePromptLayers(
    workerDefaults: WorkerDefaults,
    config: SerializableSessionConfig,
    sessionOwnerKey: string | null = null,
    boundAgentCopy: AgentCopyEntry | null = resolveBoundAgentCopy(workerDefaults, config, sessionOwnerKey) ?? null,
): PromptLayerDescriptor[] {
    const boundAgentName = config.boundAgentName;
    const layerKind = config.promptLayering?.kind ?? (boundAgentName ? "app-agent" : undefined);
    const isPilotSwarmSystemAgent = layerKind === "pilotswarm-system-agent";
    const layers: PromptLayerDescriptor[] = [];
    if (workerDefaults.frameworkBaseDescriptor) layers.push({ ...workerDefaults.frameworkBaseDescriptor,
        ...((config as ManagedSessionConfig).baseAgentPolicy?.version === "v2" ? { name: "default-v2", version: "2.1.0", promptHash: (config as ManagedSessionConfig).baseAgentPolicy!.fingerprint } : {}) });
    if (!isPilotSwarmSystemAgent && workerDefaults.appDefaultDescriptor) layers.push(workerDefaults.appDefaultDescriptor);
    if (boundAgentName) {
        if (boundAgentCopy?.descriptor) layers.push(boundAgentCopy.descriptor);
    }
    return layers;
}

/**
 * SessionManager — singleton per worker node.
 * Owns session lifecycle, wraps CopilotClient.
 *
 * Three ways a session appears:
 *   1. Brand new → createSession
 *   2. Same node, still warm → getSession returns it
 *   3. Post-hydration → local files exist → resumeSession
 *
 * @internal
 */
/**
 * Capability declaration for a model the Copilot catalog does not know.
 *
 * Returns undefined when the catalog says nothing useful — an empty override
 * is worse than none, since it would assert "no vision, no reasoning" rather
 * than "unknown".
 *
 * @internal Exported for test/unit/byok-context-window.test.mjs only.
 */
export function buildByokModelCapabilities(
    descriptor: any,
    contextTier?: string,
): { supports?: Record<string, boolean>; limits?: Record<string, unknown> } | undefined {
    if (!descriptor) return undefined;

    const supports: Record<string, boolean> = {};
    if (Array.isArray(descriptor.supportedReasoningEfforts) && descriptor.supportedReasoningEfforts.length > 0) {
        supports.reasoningEffort = true;
    }
    if (descriptor.vision) supports.vision = true;

    const limits: Record<string, unknown> = {};
    const sizes = descriptor.contextWindowSizes;
    if (sizes && typeof sizes === "object") {
        // Prefer the session's tier, else the largest declared — the catalog
        // is stating what the model can do, not what this turn will use.
        const tierValue = contextTier ? sizes[contextTier] : undefined;
        const window = Number.isFinite(tierValue)
            ? Number(tierValue)
            : Math.max(...Object.values(sizes).map((v) => Number(v)).filter((v) => Number.isFinite(v)), 0);
        if (window > 0) {
            limits.max_context_window_tokens = window;
            // max_prompt_tokens is the one that actually does anything.
            // Measured against @github/copilot-sdk 1.0.9 with kimi-k3, three
            // arms, one message each, reading session.usage_info.tokenLimit:
            //   max_context_window_tokens alone -> 128000 (the runtime default)
            //   max_prompt_tokens alone         -> 1048576
            //   both                            -> 1048576
            // tokenLimit is what the child process divides by to decide when to
            // compact, so without this line the declaration changes nothing and
            // a 1M model still compacts at ~102K.
            limits.max_prompt_tokens = window;
        }
    }
    if (descriptor.vision && typeof descriptor.vision === "object") {
        const v: Record<string, unknown> = {};
        if (Number.isFinite(descriptor.vision.maxImages)) v.max_prompt_images = Number(descriptor.vision.maxImages);
        if (Number.isFinite(descriptor.vision.maxImageBytes)) v.max_prompt_image_size = Number(descriptor.vision.maxImageBytes);
        if (Array.isArray(descriptor.vision.supportedMediaTypes)) v.supported_media_types = descriptor.vision.supportedMediaTypes;
        if (Object.keys(v).length > 0) limits.vision = v;
    }

    // `limits` is the only part that does real work, so a supports-only block
    // is dropped entirely.
    //
    // Declaring supports.reasoningEffort does NOT make the runtime send
    // reasoning_effort for a BYOK provider — measured five ways, see the note
    // at the sessionConfig call site. So a block carrying only `supports`
    // buys nothing, while still overriding runtime state for every BYOK model
    // in every deployment that has no contextWindowSizes in its catalog.
    // Measured against waldemort's catalog: 8 of its 14 models declare
    // supportedReasoningEfforts and no contextWindowSizes, so without this
    // line they would each start receiving {supports:{reasoningEffort:true}}
    // for no gain. A model that really can see gets limits.vision, so vision
    // declarations still survive.
    if (Object.keys(limits).length === 0) return undefined;
    return {
        ...(Object.keys(supports).length > 0 ? { supports } : {}),
        limits,
    };
}

/** A workflow session's shared native tool session, once set up (RT-2). */
interface WorkflowToolSessionReady {
    managed: ManagedSession;
    workerNodeId: string;
}

/**
 * Who may act for a workflow session's native tool session (E1b-R1): one lease per share, of the worker generation that
 * made it. Removing the warm handle, releasing the folders and raising the failure barrier act for the session only
 * while the lease holds it in the current generation; work of a superseded lease touches only its own handle.
 * `pending` counts its late work and teardowns still running (E1b-R3).
 */
interface WorkflowToolLease { readonly generation: number; pending: number }

/**
 * One cause that blocks a workflow session's tools until recovery (VR-2), and the lease that raised it (E1b-R3). A
 * session's barrier is the set of its causes (E1c-R1): up while any is there; each is lifted only by the work that
 * raised it.
 */
interface WorkflowToolBarrier { readonly error: Error; readonly lease: WorkflowToolLease }

/** The script states of one workflow session that share its native tool session (RT-2, E1b, E1c). */
interface WorkflowToolShare {
    /** The tools and authority the share was set up for; an executor for other ones is refused while it lives. */
    bindingKey: string;
    /** Open executors and openings in progress; the last one to close tears the share down. */
    owners: number;
    /** An authorized replacement waits only for a cut visit's outstanding cleanup. */
    draining?: Promise<void>;
    drained?: () => void;
    /** The end of the share's last tool call: calls run one at a time on the shared session. */
    tail: Promise<void>;
    ready: Promise<WorkflowToolSessionReady>;
    lease: WorkflowToolLease;
    /** Its setup outlived its deadline: what the setup made is torn down when it ends, not by the last owner. */
    late: boolean;
    /** Which owner's call started each background task, by task id (VR-3). */
    taskOwners: Map<string, object>;
}

/** How long a share's setup, an owner's authorization or an executor's tool catalog check may take (E1-R2). */
const WORKFLOW_TOOL_SETUP_DEADLINE_MS = 60_000;
/** How long listing a native session's background tasks around a tool call may take (VR-3). */
const WORKFLOW_TOOL_TASK_LIST_MS = 5_000;

function workflowToolBindingKey(binding: WorkflowToolBinding): string {
    return capabilityHash(binding);
}

/** Run `call` after the share's previous tool call has ended, whatever its result. */
function workflowToolShareSerially<T>(share: WorkflowToolShare, call: () => Promise<T>): Promise<T> {
    const result = share.tail.then(call, call);
    share.tail = result.then(() => undefined, () => undefined);
    return result;
}

/** `work`, or `onLate` (and a rejection) when it is not done within `ms`; `onLate` then gets the late result, if any. */
function withinDeadline<T>(work: Promise<T>, what: string, ms: number, onLate: (late: Promise<T>) => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { onLate(work); reject(new Error(`${what} did not finish within ${ms} ms`)); }, ms);
        (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([work, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/** `promise`, or a rejection as soon as `signal` aborts (the waiting script ended). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined,
    message = "The script ended before its workflow tools were available."): Promise<T> {
    if (!signal) return promise;
    const stopped = () => new Error(message);
    if (signal.aborted) return Promise.reject(stopped());
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(stopped());
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            value => { signal.removeEventListener("abort", onAbort); resolve(value); },
            error => { signal.removeEventListener("abort", onAbort); reject(error); },
        );
    });
}

/** The words of ModelListUnavailableError (coordinator, 2026-11-06). */
export const MODEL_LIST_UNAVAILABLE_TEXT = "The model list could not be loaded right now (the database is not reachable); try again shortly.";

/**
 * A model did not resolve because the worker's last provider-registry refresh failed and left no providers (the registry
 * fails closed; FU-10), not because the model is unknown. Retryable: the next refresh that reads the catalog restores it.
 */
export class ModelListUnavailableError extends Error {
    readonly code = "MODEL_LIST_UNAVAILABLE";
    readonly retryable = true;
    constructor() {
        super(MODEL_LIST_UNAVAILABLE_TEXT);
        this.name = "ModelListUnavailableError";
    }
}

/** What the session of a sandbox needs from its binding and from the row of the sandbox. */
function sandboxBindingView(binding: ToolsSandboxAuthorityBindingRow, sandbox: ToolsSandboxAuthoritySandboxRow): ToolsSandboxSessionBindingView {
    return {
        kind: binding.kind,
        sandboxId: sandbox.sandboxId,
        allocationId: sandbox.allocationId,
        providerId: sandbox.providerId,
        profileId: sandbox.profileId,
        profileRevision: sandbox.profileRevision,
        profileSnapshot: sandbox.profileSnapshot ?? null,
        ownerId: sandbox.ownerId,
        lifetime: sandbox.lifetime,
        membershipState: binding.membershipState,
        workspaceRef: sandbox.workspaceRef,
        workspaceRevision: sandbox.workspaceRevision,
    };
}

const LEFT_OUT_OF_POD = "the sandbox of this session runs without it, and has it after its next start if the folder can be reached then";

/** Why the optional home, the only folder of a session, is not there now. */
function homeAwayOf(error: unknown): { code: string; message: string } | null {
    const code = isToolsSandboxError(error) ? (error.details as { missingHome?: string } | undefined)?.missingHome : undefined;
    return code ? { code, message: (error as Error).message } : null;
}

/** The person's home among the attached folders of a session with a sandbox, with what this deployment adopts from it. */
function attachedHome(attach: ManagedSessionConfig["workspaceAttach"]) {
    if (attach?.homeIsWorkingFolder) return { root: attach.root, rootPath: attach.rootPath, path: attach.path, realPath: attach.realPath, adopt: attach.adopt };
    const extra = attach?.home && attach.extras?.find((one) => one.name === attach.home!.name);
    return extra ? { root: extra.root, rootPath: extra.rootPath, path: extra.path, realPath: extra.realPath, adopt: attach!.home!.adopt } : null;
}

/**
 * The agents and skills that the sandboxes of this provider wrote in the person's home, as a source of their own. Only what
 * the home itself may adopt, and never instructions. Null: the session has no such home.
 */
async function scanFolderOfSandboxProvider(attach: ManagedSessionConfig["workspaceAttach"], sandbox: { providerId: string; ownerId: string }): Promise<AdoptionSource | null> {
    const home = attachedHome(attach);
    const adopt = { agents: home?.adopt?.agents === true, skills: home?.adopt?.skills === true, instructions: false };
    if (!home || (!adopt.agents && !adopt.skills)) return null;
    const scan = await scanSandboxHomeFolder({
        rootName: home.root, rootPath: home.rootPath, home: home.realPath, person: sandbox.ownerId,
        folder: sandboxHomeFolder(sandbox.providerId), agents: adopt.agents, skills: adopt.skills,
    });
    return { kind: "sandbox", scan, adopt, attachPath: home.path };
}

/** The skills, agents and instructions of the working folder. `host`: the scan of this Worker counts when the agent has the same folder. */
async function repoScanOfTurn(files: SandboxSessionFiles, { folder, host, adopt, person }: { folder: string; host: RepoScan; adopt: WorkspaceAdopt; person: string }): Promise<RepoScan> {
    const found = await files.atTurnStart(folder, async (reader) => {
        // Not the clone that `host` found: this Worker saw other files.
        const checkout = (await files.place(folder))?.folder.clone?.path;
        return await scanRepoInSandbox(reader, { folder, checkout, adopt, queue: person });
    });
    if (found.from === "host") return host;
    return found.from === "sandbox" ? found.value : nothingFromSandbox(adopt, found.reason);
}

/** An optional extra folder that this Worker attached and the pod of the session does not have is missing for the agent. */
function leaveOutFoldersOfWorker(attach: NonNullable<ManagedSessionConfig["workspaceAttach"]>, pod: ToolsSandboxWorkspace): void {
    const isThere = (extra: { name: string; required?: boolean }) => extra.required !== false || pod.folders.some((folder) => folder.name === extra.name);
    const leftOut = (attach.extras ?? []).filter((extra) => !isThere(extra));
    if (leftOut.length === 0) return;
    attach.extras = attach.extras!.filter(isThere);
    attach.extrasUnavailable = [...(attach.extrasUnavailable ?? []), ...leftOut.map((extra) => ({
        name: extra.name, root: extra.root, ...(extra.folder ? { folder: extra.folder } : {}), code: "WORKSPACE_UNAVAILABLE",
        message: LEFT_OUT_OF_POD,
    }))];
}

/** Apply one pinned Workflow choice to a copied config and remove derived parent-folder state. */
export function pinWorkflowWorkspaceConfig(
    source: ManagedSessionConfig,
    pinned: import("./types.js").WorkflowWorkspace,
): ManagedSessionConfig {
    const config = structuredClone(source);
    delete config.workspaceAttach;
    if (pinned.workspace) {
        config.workspace = structuredClone(pinned.workspace);
        delete config.workingDirectory;
    } else {
        delete config.workspace;
        if (pinned.workingDirectory) config.workingDirectory = pinned.workingDirectory;
        else delete config.workingDirectory;
    }
    config.workspaceDefaults = pinned.defaults ? structuredClone(pinned.defaults) : null;
    return config;
}

/** Module-private non-enumerable provenance tag for tools attached via use_package. */
const ATTACHED_TOOL_PROVENANCE = Symbol("pilotswarm.attachedToolProvenance");

/**
 * Whether an owner-bound session bound to `identityId` may use `server` from `sourceId`: a static (deployment) source
 * exports it, no other capability source exports the same name, and the server's identityContexts lists that exact
 * identity. The worker keeps one identityContexts entry per name, so an approval is bound to a definition only when the
 * name has exactly one.
 */
export function identityMcpServerAdmitted(sources: CapabilitySource[], sourceId: string, server: string,
    contexts: ReadonlyMap<string, ReadonlySet<string>> | undefined, identityId: string | null): boolean {
    const exporters = sources.filter(source => Object.hasOwn(source.mcpServers ?? {}, server));
    return exporters.length === 1 && exporters[0].id === sourceId && exporters[0].source === "static"
        && mcpServerServesIdentity(contexts, server, identityId, identityRegistry().defaultIdentity().id);
}

/**
 * The selections an owner-bound session may bind: per selection, only the MCP servers identityMcpServerAdmitted allows and
 * the tools `toolAdmitted` admits (the manifest rule for the caller, ASME-ATTACH; none without it). A selection left
 * with neither is dropped.
 */
export function identityMcpSelections(selections: CapabilitySelection[], sources: CapabilitySource[],
    contexts: ReadonlyMap<string, ReadonlySet<string>> | undefined, identityId: string | null,
    toolAdmitted?: (sourceId: string, name: string) => boolean): CapabilitySelection[] {
    const out: CapabilitySelection[] = [];
    for (const selection of selections) {
        const mcpServers = selection.mcpServers.filter(server => identityMcpServerAdmitted(sources, selection.sourceId, server, contexts, identityId));
        const tools = toolAdmitted ? selection.tools.filter(name => toolAdmitted(selection.sourceId, name)) : [];
        if (mcpServers.length > 0 || tools.length > 0) out.push({ ...selection, tools, mcpServers });
    }
    return out;
}

export class SessionManager {
    /**
     * Resolved inspect viewers, keyed by session id. Static so it is shared
     * across manager instances in a worker process.
     *
     * The TTL alone does NOT bound this map: it is only consulted on read, so
     * a session touched once and never again leaves its entry behind forever.
     * A long-lived worker sees an unbounded number of session ids, so entries
     * are swept on insert once the map crosses a threshold.
     */
    private static _inspectViewerCache = new Map<string, { at: number; viewer: InspectViewer }>();
    private static readonly INSPECT_VIEWER_CACHE_SWEEP_AT = 2_000;

    private clients = new Map<string, CopilotClient>();
    /**
     * The start in progress for each pooled client.
     *
     * The Copilot SDK starts a client on its first createSession or
     * resumeSession. Its `start()` returns early only when the client is
     * already connected, so concurrent first calls each spawn a CLI process.
     * Every session then ends up on the last process, the other processes keep
     * running after `client.stop()`, and every event and tool call reaches a
     * session once per process. So sessions are created and resumed only
     * through `_createCopilotSession` / `_resumeCopilotSession`, which share
     * one start per client (`_startClient`).
     */
    private clientStarts = new WeakMap<CopilotClient, Promise<void>>();
    /**
     * The runtime process behind each pooled client (issue 329). A runtime
     * that exits without the manager stopping it takes its client out of the
     * pool at once, and every turn running on it settles with a
     * transport-loss error instead of waiting for the inactivity watchdog.
     */
    private readonly runtimeMonitor = new CopilotRuntimeMonitor(
        (client, exit) => this._onRuntimeLost(client as CopilotClient, exit),
        () => this._onRuntimeUnclaimed(),
        { runtimeOomScoreAdj: () => this.workerDefaults?.copilotRuntimeOomScoreAdj },
    );
    /** The client each warm session was created or resumed on, for the runtime-loss log (review S8). */
    private readonly runtimeClients = new WeakMap<ManagedSession, CopilotClient>();
    /** Issue 385: handles a worker shutdown dropped; its own kill tries their listed shells after the stop. */
    private readonly shutdownHandles = new WeakSet<ManagedSession>();
    /**
     * Clients this manager created over the SDK's stdio transport
     * (`createCopilotClient`), whose start must spawn a runtime the monitor
     * binds. An injected client (`manager.client = ...`) is never here.
     */
    private readonly stdioClients = new WeakSet<CopilotClient>();
    /**
     * Idle runtime stop (#331). A pooled client is in use while a warm session
     * is bound to it (warmSessionClients, counted per client object, so a
     * client shared by several keys is counted once) or while a short-lived
     * user holds a lease (model discovery, a reset's deleteSession, a session
     * being opened). When both reach zero, its idle timer starts. When the
     * timer fires and the client is still unused, the client leaves the pool
     * before it is stopped (retiringClients), so no caller can take a client
     * that is being stopped; the next user creates a fresh one.
     */
    private warmSessionClients = new Map<string, CopilotClient>();
    private clientLeases = new Map<CopilotClient, number>();
    private clientIdleTimers = new Map<CopilotClient, ReturnType<typeof setTimeout>>();
    private idleDueClients = new Set<CopilotClient>();
    private retiringClients = new WeakSet<CopilotClient>();
    /** Clients installed through the `client` setter: the caller owns them, so they are never stopped when idle. */
    private pinnedClients = new WeakSet<CopilotClient>();
    /** Pooled clients whose start succeeded. One that never started holds no session (#331). */
    private startedClients = new WeakSet<CopilotClient>();
    /** The idle-stop pass in progress; passes never overlap, and a request during one runs another after it. */
    private clientRetirement: Promise<void> | null = null;
    private clientRetirementRequested = false;
    /**
     * Backward-compat accessor for the default-token CopilotClient.
     *
     * The internal pool is keyed by transport and GitHub Copilot token (so
     * per-user keys can override `GITHUB_TOKEN` for a specific session).
     * Tests that predate the pool — and a couple of internal call sites
     * that assume a single shared client — still read or assign
     * `manager.client = fakeClient` to inject a stub. Honor that by
     * populating both the empty-key slot AND the worker-default token
     * slot so `ensureClient()` returns the fake whether or not the
     * default `GITHUB_TOKEN` was set on the constructor.
     */
    get client(): CopilotClient | undefined {
        return this.clients.get("") ?? this.clients.get(this.githubToken || "")
            ?? this.clients.get(BYOK_CLIENT_PREFIX)
            ?? this.clients.get(BYOK_CLIENT_PREFIX + (this.githubToken || ""))
            ?? this.clients.get(COPILOT_V2_CLIENT_PREFIX)
            ?? this.clients.get(COPILOT_V2_CLIENT_PREFIX + BYOK_CLIENT_PREFIX);
    }
    set client(value: CopilotClient | undefined) {
        const providerTokens = new Set<string>();
        for (const provider of this.workerDefaults.modelProviders?.allProviders ?? []) {
            const first = provider.models?.[0];
            const modelName = typeof first === "string" ? first : first?.name;
            if (!modelName) continue;
            const token = this.workerDefaults.modelProviders?.resolve(`${provider.id}:${modelName}`)?.githubToken;
            if (token) providerTokens.add(token);
        }
        if (value) {
            this.pinnedClients.add(value);
            const isRealV1 = isCopilotClientV1(value) || (value as any)?.connectionConfig?.kind === "stdio";
            const isRealV2 = isCopilotClientV2(value);
            if (!isRealV2) {
                this.clients.set("", value);
                this.clients.set(BYOK_CLIENT_PREFIX, value);
                if (this.githubToken) this.clients.set(this.githubToken, value);
                if (this.githubToken) this.clients.set(BYOK_CLIENT_PREFIX + this.githubToken, value);
                for (const token of providerTokens) this.clients.set(token, value);
                for (const token of providerTokens) this.clients.set(BYOK_CLIENT_PREFIX + token, value);
            }
            if (!isRealV1) {
                this.clients.set(COPILOT_V2_CLIENT_PREFIX, value);
                this.clients.set(COPILOT_V2_CLIENT_PREFIX + BYOK_CLIENT_PREFIX, value);
            }
        } else {
            this.clients.delete("");
            this.clients.delete(BYOK_CLIENT_PREFIX);
            this.clients.delete(COPILOT_V2_CLIENT_PREFIX);
            this.clients.delete(COPILOT_V2_CLIENT_PREFIX + BYOK_CLIENT_PREFIX);
            if (this.githubToken) this.clients.delete(this.githubToken);
            if (this.githubToken) this.clients.delete(BYOK_CLIENT_PREFIX + this.githubToken);
            for (const token of providerTokens) this.clients.delete(token);
            for (const token of providerTokens) this.clients.delete(BYOK_CLIENT_PREFIX + token);
        }
    }
    private sessions = new Map<string, ManagedSession>();
    /** How many times shutdown() has begun; see shutdownCount(). */
    private shutdownsBegun = 0;
    /** This manager's runtime generation: one per worker start. See isDraining(). */
    private generation = 0;
    /** The generation whose drain has begun, or -1. */
    private drainingGeneration = -1;
    /**
     * Sessions whose turn a drain or a lost activity lock cut, with that turn's generation. See markTurnCut for what the
     * mark does and clearTurnCut for when it ends.
     */
    private cutTurns = new Map<string, number>();
    private workflowBindingRecords = new Map<string, { recordSessionId: string; read: Promise<Record<string, unknown> | null> }>();
    private workflowSnapshots = new Map<string, {
        key: string; epoch?: number; snapshot: WorkflowCapabilitySnapshot | null; loaded: boolean; checked: boolean;
        pending?: Promise<WorkflowCapabilitySnapshot | null>;
    }>();
    private featureFlags: FeatureFlagCache | null = null;
    /** The worker's Decision host for the agent `decide` tool; null: the tool is never declared. */
    private decideToolHost: DecideToolHost | null = null;
    private decideCatalogReader: (() => Promise<DecisionCatalogSnapshot>) | null = null;
    /** Session turn control: the worker's notification hub (null when the worker has no CMS). */
    private turnControlHub: import("./turn-control.js").TurnControlHub | null = null;
    /** Session workspaces: the application's provider, or the built-in one. Null when neither is set. */
    private workspaceProvider: WorkspaceProvider | null = null;
    /** The worker's own ID, for releases this manager starts itself (eviction). */
    private workspaceWorkerNodeId: string | undefined;
    private toolsSandboxProviderRegistry: ToolsSandboxProviderRegistry = new ToolsSandboxProviderRegistry();
    private adminContributionRegistry: AdminContributionRegistry = new AdminContributionRegistry([]);
    private unsubscribeFeatureFlags: (() => void) | null = null;

    /** Live in-memory session count — worker-registry health reporting. */
    get activeSessionCount(): number {
        return this.sessions.size;
    }
    /**
     * Records which CopilotClient each warm session is bound to (keyed by
     * the GitHub Copilot token plus native/BYOK transport namespace). When
     * the token or transport changes (for example the owner edited their key in the
     * Admin Console), the warm session is destroyed at the start of the
     * next `getOrCreate` call so the next resume binds to the right
     * client. Sessions never appear in this map until they are actually
     * created/resumed in `_getOrCreateUnlocked`.
     */
    private sessionClientKeys = new Map<string, string>();
    /** Last resolved Copilot SDK version ("v1" | "v2") per session id. */
    private sessionSdkVersions = new Map<string, CopilotSdkVersion>();
    /** Last resolved SDK v2 model/auth routing per session id (used by v2 destroy-retry resume). */
    private sessionModelRoutings = new Map<string, BuiltCopilotSessionModelConfig>();
    private sessionStore: SessionStateStore | null = null;
    /** In-memory configs with non-serializable fields (tools, hooks). */
    private sessionConfigs = new Map<string, ManagedSessionConfig>();
    /**
     * Review L2: the config an in-process client gave (setConfig: its tools and hooks), kept apart from the turn-derived
     * sessionConfigs, which the worker forgets when it lets a session go (eviction, dehydrate) and the next turn sets again.
     * The client's own part is a fallback for that next turn on this worker. Forgotten with the session (destroySession).
     */
    private clientSessionConfigs = new Map<string, ManagedSessionConfig>();
    private workflowParentConfigs = new Map<string, SerializableSessionConfig & { excludedTools?: string[] }>();
    private workflowParentAgentTools = new Map<string, WorkflowAgentToolContext>();
    /** Every open workflow tool executor (each script state's own; RT-2), for shutdown. */
    private workflowExecutors = new Set<WorkflowToolExecutor>();
    /**
     * Per workflow session, the native tool session its open executors share (RT-2, E1b): reserved before its
     * asynchronous setup, counted by owner, its tool calls run one at a time, and torn down only when the last owner
     * closes. A new share waits for the previous one's teardown.
     */
    private workflowToolShares = new Map<string, WorkflowToolShare>();
    private workflowToolTeardowns = new Map<string, Promise<void>>();
    /**
     * A generation fence (E1-R4): shutdown closes workflow tools and starts a new generation; a start opens them again,
     * to openings of the new generation only.
     */
    private workflowToolsClosing = false;
    private workflowToolGeneration = 0;
    private workflowToolSetupDeadlineMs = WORKFLOW_TOOL_SETUP_DEADLINE_MS;
    /** Per workflow session, the lease that holds its native tool session from its setup until its teardown succeeded (E1b-R1). */
    private workflowToolHolders = new Map<string, WorkflowToolLease>();
    /** Per workflow session, a failure that may have left native work or folders behind: its tools wait for recovery. */
    private workflowExecutorFailures = new Map<string, Set<WorkflowToolBarrier>>();
    /** Only application-supplied tools; resolved registry/platform handlers are never cached as inputs. */
    private sessionApplicationTools = new Map<string, Tool<any>[]>();
    /**
     * SESSION-TOOL-BIND: per session, the exact application tools setConfig bound by name, under one configuration
     * version. Replaced as a whole by each setConfig, dropped when the session ends; never shared across sessions and
     * never held on a tool object.
     */
    private sessionToolBindings = new Map<string, { readonly version: number; readonly tools: ReadonlyMap<string, object> }>();
    private sessionToolBindingVersion = 0;
    /** One authorized agent snapshot per turn, also used by dynamic prompt callbacks. */
    private sessionAgentCopies = new Map<string, AgentCopyEntry | undefined>();
    /** CLI declarations and MCP grants require a new SDK handle when they change. */
    private sessionBindingFingerprints = new Map<string, string>();
    /** d4m4: Sessions that materialized a managed adoption snapshot on this worker; Worker sessions never touch fs.rmSync. */
    private managedAdoptionSnapshotSessions = new Set<string>();
    /** n5m2: Unique per-worker snapshot base tag so sibling workers sharing /tmp never collide or sweep each other. */
    private readonly managedAdoptionWorkerTag = `sm-${crypto.randomUUID().slice(0, 8)}-pid-${process.pid}`;
    getManagedAdoptionSnapshotTag(): string {
        return this.managedAdoptionWorkerTag;
    }
    /** Worker-level tool registry — shared reference from PilotSwarmWorker. */
    private toolRegistry = new Map<string, Tool<any>>();
    /** Per-package tool maps, so a session prefers ITS package's handler on a name collision. */
    private packageToolRegistry: Map<string, Map<string, Tool<any>>> | null = null;
    /** Package-owned names cannot be attached without the matching agent package binding. */
    private packageToolNames = new Set<string>();
    /** Names registered by deployment code — a package tool must never shadow these. */
    private staticToolNames: Set<string> | null = null;
    /** Worker-level defaults for building blocks. */
    private workerDefaults: WorkerDefaults;
    /** Base directory for local session state files. */
    private sessionStateDir: string;
    /** Shared facts store used to build always-on facts tools. */
    private factStore: FactStore | null = null;
    /** Optional, separately-injected graph store (07 D2). Present iff a
     * graphDatabaseUrl was configured; gates graph-tool registration. */
    private graphStore: GraphStore | null = null;
    /** Shared CMS catalog used to build always-on inspect tools. */
    private sessionCatalog: SessionCatalog | null = null;
    /**
     * Last-seen fingerprint of each dynamic system-message section, per
     * session. The provider caches the request prefix, so any byte that
     * moves in the system message between two turns costs the whole cache
     * behind it. Measured on waldemort chk (2026-08-30): the wake-up note
     * (fixed by orchestration 1.0.71) was one mover, but user→user turns
     * still changed the prompt size 29% of the time with no note present.
     * This map is how we find the rest: a `session.prompt_sections` event is
     * recorded whenever a section's hash changes, naming the section and
     * the size delta. Read it next to the CLI's "(N chars)" echo — a size
     * change with no section event means the mover is on the CLI side.
     */
    private promptSectionDigests = new Map<string, Record<string, { sha: string; chars: number }>>();
    /** Duroxide client used by tuner-only inspect tools. */
    private _duroxideClient: any = null;
    private _refreshModelProviders: (() => Promise<void>) | null = null;
    /** The last provider-registry refresh failed (setModelProviders `unavailable`). */
    private _modelListUnavailable = false;
    /** Lineage lookup for ancestor/descendant facts access. */
    private _getLineageSessionIds: ((sessionId: string) => Promise<string[]>) | null = null;
    /** Per-session critical sections; protects the SDK session handle and local session.db. */
    private sessionLocks = new Map<string, Promise<void>>();
    /** Last local activity per session — feeds the autonomous eviction clock. */
    private sessionLastTouchedAt = new Map<string, number>();
    /** Identity sessions: a session's identity mode never changes once created, so it is read once. */
    private sessionIdentityModes = new Map<string, SessionIdentityMode>();
    /** The resolved trusted tool caller identity of each session (WO-TOOL-DECL); a session's identity never changes. */
    private toolCallerIdentities = new Map<string, string>();
    /** The bound identity of each session's MCP calls (_mcpCallerIdentityId), once resolved. */
    private mcpCallerIdentities = new Map<string, string>();
    /** The session-bound HTTP MCP gate, created on first use. */
    private mcpHttpGate: McpHttpGateHost | null = null;
    /** The worker-owned STDIO MCP hosts, created on first use. */
    private stdioHosts: StdioHostRegistry | null = null;
    /** A session's STDIO host teardown in progress: a later dispatch or destroy waits for it. */
    private mcpHostTeardowns = new Map<string, Promise<void>>();
    /** Number of idle/drain eviction attempts skipped because snapshot probing failed (issue #317). Read by tests only. */
    private evictionProbeSkips = 0;
    private readonly adminScope: AdminScope;

    constructor(
        private githubToken?: string,
        sessionStore?: SessionStateStore | null,
        workerDefaults?: WorkerDefaults,
        sessionStateDir?: string,
    ) {
        this.adminScope = validateAdminScope(process.env);
        this.sessionStore = sessionStore ?? null;
        this.workerDefaults = workerDefaults ?? {};
        this.sessionStateDir = sessionStateDir ?? DEFAULT_SESSION_STATE_DIR;
    }

    /**
     * Artifact store, assigned by the worker after construction.
     *
     * Set here rather than taken as a constructor argument because the worker
     * builds its store after the SessionManager, and the only consumer is the
     * write bundle's patch artifacts — which degrade to a clear refusal when
     * it is absent rather than failing a turn.
     */
    artifactStore: import("./session-store.js").ArtifactStore | null = null;
    /** Whether this worker runs workflow scripts; set by the worker at start. On by default (an opt-out since 2026-11-08T15:45Z). */
    workflowScriptsEnabled = true;
    /** The deployment's step-kind policy (PILOTSWARM_WORKFLOW_STEP_KINDS); set by the worker at start, null for none. */
    workflowStepKinds: import("./workflow/step-kind-policy.js").WorkflowStepKindPolicy | null = null;
    /** The worker's provider-type catalog; null until the worker loads it. */
    private modelProviderTypes: import("./model-providers.js").ModelProviderRegistry | null = null;
    /** Optional ToolsSandbox runtime wiring for managed (`dedicated`/`shared`) sessions. */
    private toolsSandboxRuntime: ToolsSandboxRuntimeWiring | null = null;
    private toolsSandboxDispatcher: ToolsSandboxDispatcher | null = null;
    private readonly defaultToolsSandboxOwnerId = `worker-${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
    /**
     * Immutable per-lifetime sandbox kind cache so Worker (`{ kind: "null" }`)
     * sessions perform zero extra binding queries/awaits on hot paths.
     */
    private readonly sessionSandboxKindCache = new Map<string, { lifetimeId: string | null; kind: "null" | "dedicated" | "shared" }>();
    /**
     * Resolved managed sandbox context per active session (used by openWorkflowToolExecutor,
     * captureWorkflowToolBinding, and resolveWorkflowScriptSandbox). Absent for Worker sessions.
     */
    private readonly sessionManagedContexts = new Map<string, {
        binding: ToolsSandboxSessionBindingView;
        routingTable: ToolsSandboxRoutingTable;
        catalog: ToolsSandboxCatalog;
        definitions?: ToolsSandboxTurnDefinitions;
        /** null: the session has no folders. */
        workspace?: ToolsSandboxWorkspace | null;
        /** The session's composed tools, which carry the origin of their identity rows, and its own tools' live binding. */
        tools: ReadonlyMap<string, { name: string }>;
        sessionTools: SessionToolBindingView | null;
    }>();

    /** Cached names-only Worker CLI built-in tool list per CopilotClient + sdkVersion + model (never stores schemas). */
    private readonly sdkBuiltInToolNamesCache = new WeakMap<object, Map<string, readonly string[]>>();
    /** Copilot runtime client -> the built-in tool names its sessions really get, by SDK version, model and provider. */
    private readonly sessionBuiltInToolNamesCache = new WeakMap<object, Map<string, Promise<readonly string[]>>>();
    /** The most time for each step of that question. */
    private readonly toolNamesStepTimeoutMs: number = 10_000;

    setToolsSandboxRuntime(runtime: ToolsSandboxRuntimeWiring | null): void {
        this.toolsSandboxRuntime = runtime;
        this.toolsSandboxDispatcher = runtime
            ? new ToolsSandboxDispatcher({
                providers: runtime.providers,
                authority: runtime.authority,
                journal: runtime.journal,
                writerLeases: runtime.writerLeases,
                ownerId: runtime.ownerId ?? this.defaultToolsSandboxOwnerId,
                ...(runtime.releaseStoppedSandbox ? { releaseStoppedSandbox: runtime.releaseStoppedSandbox } : {}),
            })
            : null;
    }

    getToolsSandboxRuntime(): ToolsSandboxRuntimeWiring | null {
        return this.toolsSandboxRuntime;
    }

    /** @internal Wait (bounded) for pending durable ToolsSandbox cancel-mark writes to settle. */
    async awaitPendingToolsSandboxCancelMarks(timeoutMs = 5_000): Promise<{ timedOut: boolean; pendingCount: number }> {
        const dispatcher = this.toolsSandboxDispatcher;
        if (!dispatcher || typeof dispatcher.awaitPendingCancelMarks !== "function") {
            return { timedOut: false, pendingCount: 0 };
        }
        const timedOut = await dispatcher.awaitPendingCancelMarks(timeoutMs);
        return { timedOut, pendingCount: dispatcher.pendingCancelMarkCount };
    }

    /**
     * Derive unoverridable ToolsSandbox placement for a durable child (`spawn_agent`,
     * Workflow agent steps) from its parent session's binding.
     *
     * - Worker (`{ kind: "null" }`) parent: returns `{}` with ZERO extra DB queries
     *   when cached in `sessionSandboxKindCache`.
     * - Dedicated parent: returns a new Dedicated selection pinned to the parent's
     *   exact `(providerId, profileId, profileRevision)`.
     * - Shared parent: verifies owner / trust / workspace compatibility and joins
     *   the exact same `sandboxId`.
     * - Unreadable / missing parent binding: fails closed with `SANDBOX_BINDING_MISSING`
     *   (never falls back to `{ kind: "null" }`).
     */
    /**
     * Seed the bounded per-lifetime kind cache from an already-fetched
     * SessionRow (0 extra DB queries) so spawn/Workflow resolvers know a
     * Worker session's immutable `{ kind: "null" }` binding without re-querying.
     */
    noteSessionSandboxKind(
        sessionId: string,
        lifetimeId: string | null | undefined,
        kind: "null" | "dedicated" | "shared" | null | undefined,
    ): void {
        // A cached kind is valid ONLY for a concrete lifetimeId; never store lifetime-less entries.
        if (!kind || typeof lifetimeId !== "string" || lifetimeId.trim().length === 0) return;
        if (this.sessionSandboxKindCache.size >= 4096) {
            const oldest = this.sessionSandboxKindCache.keys().next().value;
            if (oldest !== undefined) this.sessionSandboxKindCache.delete(oldest);
        }
        this.sessionSandboxKindCache.set(sessionId, {
            lifetimeId,
            kind,
        });
    }

    /** True when this worker already holds a cached sandbox kind or live managed context for sessionId. */
    hasCachedSessionSandbox(sessionId: string): boolean {
        return this.sessionSandboxKindCache.has(sessionId) || this.sessionManagedContexts.has(sessionId);
    }

    /**
     * Published package tools NEVER gain
     * `sandboxTrustedControl`. Deployment-registered static tools keep their
     * `sandboxTrustedControl: true` declaration both when listed directly and
     * when attached via `use_package` from a static source — verified strictly
     * by provenance and exact registry object identity (`===`), never by name alone.
     * @internal
     */
    _resolveTrustedControlToolObjectsForManaged(
        staticUserTools: readonly any[],
        attachedPackageTools: readonly any[],
    ): Set<any> {
        const trustedObjects = new Set<any>();
        const seenTrustedNames = new Set<string>();
        for (const t of staticUserTools) {
            const name = typeof t?.name === "string" ? t.name : "";
            if (!name) continue;
            if (this.packageToolNames.has(name)) continue;
            if (t?.sandboxTrustedControl !== true) continue;
            // When a static tool registry is present, verify exact object identity so an
            // impostor user tool sharing the name of a static trusted-control tool is dropped.
            if (this.toolRegistry.has(name) && this.toolRegistry.get(name) !== t) continue;
            if (seenTrustedNames.has(name)) continue;
            seenTrustedNames.add(name);
            trustedObjects.add(t);
        }
        for (const t of attachedPackageTools) {
            const name = typeof t?.name === "string" ? t.name : "";
            if (!name || this.packageToolNames.has(name)) continue;
            if (t?.sandboxTrustedControl !== true) continue;
            const prov = (t as any)?.[ATTACHED_TOOL_PROVENANCE];
            if (prov && prov.source !== "static") continue;
            const candidate = prov ? prov.originalTool : t;
            if (this.staticToolNames && !this.staticToolNames.has(name)) continue;
            const registered = this.toolRegistry.get(name);
            if (!registered || registered !== candidate) continue;
            if (seenTrustedNames.has(name)) continue;
            seenTrustedNames.add(name);
            trustedObjects.add(t);
        }
        return trustedObjects;
    }

    _resolveTrustedControlToolNamesForManaged(
        staticUserTools: readonly any[],
        attachedPackageTools: readonly any[],
    ): Set<string> {
        const names = new Set<string>();
        for (const t of this._resolveTrustedControlToolObjectsForManaged(staticUserTools, attachedPackageTools)) {
            if (typeof t?.name === "string" && t.name) names.add(t.name);
        }
        return names;
    }

    async resolveChildToolsSandboxForSpawn(
        parentSessionId: string,
        opts: {
            readonly childOwner: import("./types.js").SessionOwnerInfo | null;
            readonly parentLifetimeId?: string | null;
            readonly childTrustPolicy?: string | null;
            readonly childWorkspaceRef?: string | null;
            readonly explicitOverride?: unknown;
        },
    ): Promise<{
        readonly toolsSandbox?: import("./tools-sandbox.js").ToolsSandboxSelection;
        readonly resolvedToolsSandboxProfile?: import("./cms.js").ResolvedToolsSandboxProfileRef | null;
    }> {
        if (opts.explicitOverride !== undefined) {
            resolveChildToolsSandboxInheritance({
                parentBinding: { kind: "null" },
                explicitOverride: opts.explicitOverride,
                childOwnerId: null,
            });
        }
        const cached = this.sessionSandboxKindCache.get(parentSessionId);
        // Honor cached null ONLY when BOTH cached.lifetimeId AND
        // opts.parentLifetimeId are non-empty strings and match exactly!
        if (cached && cached.kind === "null"
            && typeof cached.lifetimeId === "string" && cached.lifetimeId.length > 0
            && typeof opts.parentLifetimeId === "string" && opts.parentLifetimeId.length > 0
            && cached.lifetimeId === opts.parentLifetimeId) {
            return { toolsSandbox: { kind: "null" } };
        }

        let parentBindingView: ToolsSandboxSessionBindingView | null = this.sessionManagedContexts.get(parentSessionId)?.binding ?? null;
        if (!parentBindingView) {
            const authority = this.toolsSandboxRuntime?.authority
                ?? (typeof (this.sessionCatalog as any)?.requireSessionSandboxBinding === "function"
                    ? (this.sessionCatalog as any)
                    : null);
            if (!authority) {
                return {};
            }
            const stored = await authority.requireSessionSandboxBinding(parentSessionId);
            if (!stored || typeof stored.kind !== "string") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Parent session "${parentSessionId}" ToolsSandbox binding is missing or unreadable.`,
                });
            }
            if (stored.lifetimeId) {
                this.sessionSandboxKindCache.set(parentSessionId, {
                    lifetimeId: stored.lifetimeId,
                    kind: stored.kind,
                });
            }
            if (stored.kind === "null") {
                return { toolsSandbox: { kind: "null" } };
            }
            if (!stored.sandboxId) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Parent managed session "${parentSessionId}" has no sandboxId in its stored binding.`,
                });
            }
            const sbRow = await authority.getToolsSandbox(stored.sandboxId);
            if (!sbRow) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Parent ToolsSandbox "${stored.sandboxId}" referenced by session "${parentSessionId}" is missing.`,
                });
            }
            parentBindingView = sandboxBindingView(stored, sbRow);
        }

        const { canonicalToolsSandboxOwnerId, resolveEffectiveSpawnOwner, SYSTEM_USER_PRINCIPAL } = await import("./cms.js");
        let effectiveOwner = opts.childOwner;
        if (!effectiveOwner && this.sessionCatalog) {
            effectiveOwner = await resolveEffectiveSpawnOwner(
                (id) => this.sessionCatalog!.getSession(id),
                parentSessionId,
            );
        }
        if (!effectiveOwner
            || (effectiveOwner.provider === SYSTEM_USER_PRINCIPAL.provider
                && effectiveOwner.subject === SYSTEM_USER_PRINCIPAL.subject)) {
            throw new ToolsSandboxError({
                code: "FORBIDDEN",
                retryable: false,
                message: `Cannot bind child of "${parentSessionId}" to a managed ToolsSandbox under the shared system principal or without an authenticated owner.`,
            });
        }
        const childOwnerId = canonicalToolsSandboxOwnerId(effectiveOwner);
        const inherited = resolveChildToolsSandboxInheritance({
            parentBinding: parentBindingView,
            explicitOverride: opts.explicitOverride,
            childOwnerId,
            childTrustPolicy: opts.childTrustPolicy,
            childWorkspaceRef: opts.childWorkspaceRef,
        });
        if (inherited.kind === "null") {
            return { toolsSandbox: { kind: "null" } };
        }
        if (inherited.kind === "dedicated") {
            return {
                toolsSandbox: { kind: "dedicated", profileId: inherited.profileId },
                resolvedToolsSandboxProfile: {
                    providerId: inherited.providerId,
                    profileId: inherited.profileId,
                    profileRevision: inherited.profileRevision,
                    ...(parentBindingView.profileSnapshot ? { profileSnapshot: parentBindingView.profileSnapshot } : {}),
                },
            };
        }
        return {
            toolsSandbox: { kind: "shared", sandboxId: inherited.sandboxId },
            resolvedToolsSandboxProfile: null,
        };
    }

    /**
     * Resolve whether a Workflow session is Worker (`null`) or Managed and whether
     * its pinned profile supports managed script states.
     *
     * - Worker (`null`) sessions hit `sessionSandboxKindCache` after the first
     *   lifetime read -> ZERO extra DB queries across repeated script states.
     * - Unreadable bindings or non-null bindings without runtime wiring fail closed
     *   with `SANDBOX_BINDING_MISSING` (never catch-to-null).
     * - Reflects real `routingTable.supportsManagedScripts` / `executorCapabilities.supportsScripts`.
     */
    async resolveWorkflowScriptSandbox(
        sessionId: string,
        opts?: { readonly lifetimeId?: string | null },
    ): Promise<{ readonly kind: "null" | "dedicated" | "shared"; readonly supportsScripts: boolean }> {
        const cached = this.sessionSandboxKindCache.get(sessionId);
        // Only honor a cached null when BOTH cached.lifetimeId AND opts.lifetimeId are
        // concrete non-empty strings and match (never reuse across lifetimes after a restore).
        if (cached && cached.kind === "null"
            && typeof cached.lifetimeId === "string" && cached.lifetimeId.length > 0
            && typeof opts?.lifetimeId === "string" && opts.lifetimeId.length > 0
            && cached.lifetimeId === opts.lifetimeId) {
            return { kind: "null", supportsScripts: false };
        }
        const activeCtx = this.sessionManagedContexts.get(sessionId);
        if (activeCtx && activeCtx.binding.kind !== "null") {
            return {
                kind: activeCtx.binding.kind,
                supportsScripts: activeCtx.routingTable.supportsManagedScripts,
            };
        }
        const authority = this.toolsSandboxRuntime?.authority
            ?? (typeof (this.sessionCatalog as any)?.requireSessionSandboxBinding === "function"
                ? (this.sessionCatalog as any)
                : null);
        if (!authority) {
            return { kind: "null", supportsScripts: false };
        }
        const stored = await authority.requireSessionSandboxBinding(sessionId);
        if (!stored || typeof stored.kind !== "string") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Workflow session "${sessionId}" ToolsSandbox binding is missing or unreadable.`,
            });
        }
        if (typeof stored.lifetimeId === "string" && stored.lifetimeId.length > 0) {
            this.sessionSandboxKindCache.set(sessionId, {
                lifetimeId: stored.lifetimeId,
                kind: stored.kind,
            });
        }
        if (stored.kind === "null") {
            return { kind: "null", supportsScripts: false };
        }
        if (!this.toolsSandboxRuntime) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Managed Workflow session "${sessionId}" (${stored.kind}) cannot run scripts because no ToolsSandbox runtime is wired on this worker.`,
            });
        }
        if (!stored.sandboxId) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Managed Workflow session "${sessionId}" has no sandboxId in its stored binding.`,
            });
        }
        const sbRow = await authority.getToolsSandbox(stored.sandboxId);
        if (!sbRow) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `ToolsSandbox "${stored.sandboxId}" referenced by Workflow session "${sessionId}" is missing.`,
            });
        }
        const bindingView: ToolsSandboxSessionBindingView = {
            kind: stored.kind,
            sandboxId: sbRow.sandboxId,
            allocationId: sbRow.allocationId,
            providerId: sbRow.providerId,
            profileId: sbRow.profileId,
            profileRevision: sbRow.profileRevision,
            profileSnapshot: sbRow.profileSnapshot ?? null,
            ownerId: sbRow.ownerId,
            lifetime: sbRow.lifetime,
            membershipState: stored.membershipState,
            workspaceRef: sbRow.workspaceRef,
            workspaceRevision: sbRow.workspaceRevision,
        };
        const execCaps = this.toolsSandboxRuntime.resolveSessionOpenCapabilities
            ? (await this.toolsSandboxRuntime.resolveSessionOpenCapabilities(sessionId, bindingView)).capabilities
            : { tools: [], mcpServers: [], supportsScripts: false };
        return {
            kind: stored.kind,
            supportsScripts: execCaps.supportsScripts === true,
        };
    }

    /**
     * Query the Worker Copilot CLI native built-in tool NAMES ONLY via
     * `client.rpc.tools.list` (managed sessions only; never called for Worker
     * `{ kind: "null" }` sessions). Used strictly for composing `builtin:<name>`
     * deny exclusions, and for selecting the provider `toolFamily` when it already
     * names the Codex family — NEVER imports or retains raw Worker tool
     * definitions/schemas. Fails closed with retryable `PROVIDER_UNAVAILABLE` if unreadable.
     */
    private async _listWorkerCliBuiltInNames(
        client: CopilotClient,
        sdkVersion: CopilotSdkVersion,
        model: string,
    ): Promise<readonly string[]> {
        const cacheKey = `${sdkVersion}:${model}`;
        let perClient = this.sdkBuiltInToolNamesCache.get(client);
        let names = perClient?.get(cacheKey);
        if (!names) {
            const starting = this._startClient(client);
            if (starting) await starting;
            const toolsRpc = (client as any)?.rpc?.tools;
            if (typeof toolsRpc?.list !== "function") {
                throw new ToolsSandboxProviderError({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.PROVIDER_UNAVAILABLE,
                    message: "Copilot runtime does not expose rpc.tools.list; cannot determine Worker built-in tool names for managed sandbox session.",
                });
            }
            const listed = await toolsRpc.list(model ? { model } : {});
            if (!listed || !Array.isArray(listed.tools)) {
                throw new ToolsSandboxProviderError({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.PROVIDER_UNAVAILABLE,
                    message: "Copilot runtime returned an unreadable built-in tool list.",
                });
            }
            const fetchedNames: readonly string[] = Object.freeze(
                listed.tools
                    .map((t: any) => (typeof t?.name === "string" ? t.name : ""))
                    .filter((name: string) => name.length > 0),
            );
            names = fetchedNames;
            if (!perClient) {
                perClient = new Map();
                this.sdkBuiltInToolNamesCache.set(client, perClient);
            }
            perClient.set(cacheKey, fetchedNames);
        }
        return names;
    }

    /**
     * The built-in tool NAMES that the Worker CLI really gives a session with this
     * model. `rpc.tools.list` answers the standard family for several GPT models
     * whose sessions get `apply_patch` and `rg`: the CLI decides that only when a
     * session opens. So this opens an empty session (no model call, no tools, its own
     * empty folder), reads its tool names and deletes it. Asked once per runtime,
     * model and provider. Null, with a warning, when the CLI does not answer in time
     * or names no edit or search tool: the caller then uses the listed names, and the
     * next open asks again. While the CLI still opens an earlier empty session, no
     * open starts another one.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla SelectWorkerToolFamily
    private async _listSessionBuiltInNames(
        client: CopilotClient,
        sdkVersion: CopilotSdkVersion,
        cacheKey: string,
        modelConfig: Record<string, unknown>,
    ): Promise<readonly string[] | null> {
        let perClient = this.sessionBuiltInToolNamesCache.get(client);
        if (!perClient) {
            perClient = new Map();
            this.sessionBuiltInToolNamesCache.set(client, perClient);
        }
        const cache = perClient;
        let names = cache.get(cacheKey);
        if (!names) {
            const question = this._readSessionBuiltInNames(client, sdkVersion, modelConfig);
            names = question.names;
            cache.set(cacheKey, names);
            names.catch(() => question.over.then(() => cache.delete(cacheKey)));
        }
        try {
            return await names;
        } catch (err: unknown) {
            console.warn(`[SessionManager] Cannot read which built-in tools the Copilot runtime gives a session with model `
                + `${JSON.stringify(modelConfig.model ?? null)}: ${normalizeError(err).message}. This open uses the listed tools; a later one asks again.`);
            return null;
        }
    }

    /** `over` never rejects. It ends when the empty session is gone, also one that opens long after `names` gave up. */
    private _readSessionBuiltInNames(
        client: CopilotClient,
        sdkVersion: CopilotSdkVersion,
        modelConfig: Record<string, unknown>,
    ): { readonly names: Promise<readonly string[]>; readonly over: Promise<void> } {
        const probeId = `pilotswarm-tool-names-${randomUUID()}`;
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-tool-names-"));
        const inTime = async <T>(what: string, work: () => T | Promise<T>): Promise<T> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`${what} took longer than ${this.toolNamesStepTimeoutMs} ms`)), this.toolNamesStepTimeoutMs);
            });
            try {
                return await Promise.race([Promise.resolve().then(work), late]);
            } finally {
                clearTimeout(timer);
            }
        };
        const close = async (session: any): Promise<void> => {
            try { await inTime("closing the empty session", () => session?.disconnect?.()); } catch { /* the delete below ends it too */ }
            try {
                fs.rmSync(folder, { recursive: true, force: true });
                await inTime("deleting the empty session", () => (client as any).deleteSession?.(probeId)).catch(() =>
                    fs.rmSync(path.join(this.getSessionStateDir(), probeId), { recursive: true, force: true }));
            } catch (err: unknown) {
                console.warn(`[SessionManager] Cannot remove the files of the empty session ${probeId}: ${normalizeError(err).message}`);
            }
        };
        const opening: Promise<any> = this._createCopilotSession(client, {
            sessionId: probeId,
            ...modelConfig,
            workingDirectory: folder,
            tools: sdkVersion === "v2" ? { definitions: [] } : [],
            customAgents: [],
            customAgentsLocalOnly: true,
            excludedBuiltinAgents: NATIVE_BUILTIN_AGENTS,
            skipCustomInstructions: true,
            enableOnDemandInstructionDiscovery: false,
            enableFileHooks: false,
            enableConfigDiscovery: false,
            enableHostGitOperations: false,
            onPermissionRequest: async () => ({ kind: "reject" }),
        });
        const read = async (): Promise<readonly string[]> => {
            const toolsRpc = (await inTime("opening an empty session", () => opening))?.rpc?.tools;
            if (typeof toolsRpc?.initializeAndValidate === "function") await inTime("preparing its tools", () => toolsRpc.initializeAndValidate());
            const metadata: any = await inTime("reading its tools", () => toolsRpc.getCurrentMetadata());
            const names = (Array.isArray(metadata?.tools) ? metadata.tools : [])
                .map((tool: any) => (typeof tool?.name === "string" ? tool.name : ""))
                .filter((name: string) => name.length > 0);
            if (!names.some((name: string) => EDIT_AND_SEARCH_TOOLS.has(name))) throw new Error("its tool list names no edit or search tool");
            return Object.freeze(names);
        };
        let stillOpening = true;
        opening.then(() => { stillOpening = false; }, () => { stillOpening = false; });
        const answer = read();
        const over = answer.then(() => undefined, () => undefined).then(() => opening).then(close, () => close(null));
        const names = answer.finally(() => (stillOpening ? undefined : over));
        return { names, over };
    }

    /** Store full config (with tools/hooks) for a session. Called by PilotSwarmClient. */
    setConfig(sessionId: string, config: ManagedSessionConfig): void {
        this.sessionConfigs.set(sessionId, config);
        this.clientSessionConfigs.set(sessionId, config);
        if (config.tools?.length) this.sessionApplicationTools.set(sessionId, [...config.tools]);
        else this.sessionApplicationTools.delete(sessionId);
        this._bindSessionTools(sessionId, config.tools ?? []);
    }

    /**
     * SESSION-TOOL-BIND: bind a session's application tools, replacing its previous binding at once. A built-in or a
     * package tool is never bound here (it keeps its own origin's row), and a name given twice binds neither copy. The
     * binding only says which exact object this session offers under a name; its "tool:<name>" row decides every offer
     * and call, live.
     */
    private _bindSessionTools(sessionId: string, tools: readonly unknown[]): void {
        const bound = new Map<string, object>();
        const repeated = new Set<string>();
        const taken: string[] = [];
        for (const tool of tools) {
            if (!tool || typeof tool !== "object") continue;
            const name = (tool as { name?: unknown }).name;
            if (typeof name !== "string" || !name || isBuiltinToolDefinition(tool) || packageToolOrigin(tool)) continue;
            if (this._sessionToolNameTaken(tool)) { taken.push(name); continue; }
            if (bound.has(name) || repeated.has(name)) {
                bound.delete(name);
                repeated.add(name);
                continue;
            }
            bound.set(name, tool);
        }
        if (bound.size) this.sessionToolBindings.set(sessionId, Object.freeze({ version: ++this.sessionToolBindingVersion, tools: bound }));
        else this.sessionToolBindings.delete(sessionId);
        if (taken.length || repeated.size) {
            console.warn(`[SessionManager] session=${sessionId} per-session tools not bound (a worker-registered, built-in, package or MCP tool owns the name, or the name is given twice): ${[...taken, ...repeated].join(", ")}`);
        }
    }

    /**
     * SESSION-TOOL-BIND (Security finding 1): each of the session's own application tools in a turn's resolved set is
     * replaced by a per-session copy that carries its session origin, so its offer and every call (through any later
     * wrapper) take only this session's live binding, never a worker-global row of the same name. A tool bound at this
     * view keeps working while that binding is in force; any other (undeclared, repeated, replaced) is refused. The
     * worker's own registered object, a built-in and a package tool keep their own rows.
     */
    private _markSessionTools(sessionId: string, tools: Tool<any>[], view: SessionToolBindingView): Tool<any>[] {
        const own = this.sessionApplicationTools.get(sessionId);
        if (!own?.length) return tools;
        return tools.map((tool) => {
            if (!own.includes(tool) || isBuiltinToolDefinition(tool) || packageToolOrigin(tool)) return tool;
            const name = String((tool as { name?: unknown }).name ?? "");
            if (this.toolRegistry.get(name) === tool) return tool;
            const bound = view.bound(name, tool);
            return markSessionToolOrigin(tool, bound ? () => view.bound(name) : () => false);
        });
    }

    /**
     * SESSION-TOOL-BIND (Security condition 1, ruling 3): a session's own tool never takes the place of a worker-registered
     * tool, a built-in (PilotSwarm or Copilot CLI), a package tool or an MCP method's CLI tool ("<server>-<method>") of its
     * name. Such a tool is never bound
     * and is left out of the session's composed tools, so the other tool keeps its own row and handler. The worker's own
     * registered object is not a session tool (it keeps its global row).
     */
    private _sessionToolNameTaken(tool: unknown): boolean {
        const name = tool && typeof tool === "object" ? (tool as { name?: unknown }).name : undefined;
        if (typeof name !== "string" || !name) return false;
        if (this.toolRegistry.get(name) === tool) return false;
        // Ruling 3: a name the worker registers belongs to the worker's tool; a session tool of that name is never bound.
        if (this.toolRegistry.has(name)) return true;
        if ((PILOTSWARM_BUILTIN_TOOL_NAMES as readonly string[]).includes(name)
            || (COPILOT_CLI_BUILTIN_TOOL_NAMES as readonly string[]).includes(name)) return true;
        const sources = this.workerDefaults.getCapabilitySources?.() ?? [];
        if (this.packageToolNames.has(name) || sources.some(source => source.packageId && source.tools.has(name))) return true;
        const servers = new Set<string>([
            ...Object.keys(this.workerDefaults.mcpServers ?? {}), ...Object.keys(this.workerDefaults.baseMcpServers ?? {}),
            ...(this.workerDefaults.deploymentMcpNames ?? []), ...sources.flatMap(source => Object.keys(source.mcpServers ?? {})),
        ]);
        for (const server of servers) if (name.startsWith(`${server}-`)) return true;
        return false;
    }

    /** SESSION-TOOL-BIND: a turn's view of the session's binding, valid only while that exact binding is in force. */
    private _sessionToolView(sessionId: string): SessionToolBindingView {
        const taken = this.sessionToolBindings.get(sessionId);
        return {
            bound: (name, tool) => {
                const live = this.sessionToolBindings.get(sessionId);
                if (!taken || live !== taken) return false;
                const object = live.tools.get(name);
                return object !== undefined && (tool === undefined || tool === object);
            },
        };
    }

    private async _allowedModelProviderIds(sessionId: string): Promise<Set<string> | null> {
        const registry = this.workerDefaults.modelProviders;
        if (!registry) return null;
        const eligible = this.sessionCatalog ? await eligibleModelProviderIds(this.sessionCatalog, sessionId) : null;
        return eligible ?? new Set(registry.allProviders.map((provider) => provider.id));
    }

    /** Get a viewer-scoped model summary for in-session LLM tools. */
    async getModelSummary(sessionId: string): Promise<string | undefined> {
        const registry = this.workerDefaults.modelProviders;
        if (!registry) return undefined;
        const allowed = await this._allowedModelProviderIds(sessionId);
        return registry.getModelSummaryForLLM(allowed ?? undefined);
    }

    async normalizeModelRefForSession(
        sessionId: string,
        model: string,
        options?: { requireQualified?: boolean },
    ): Promise<string> {
        const ref = String(model || "").trim();
        const provider = ref.includes(":") ? ref.slice(0, ref.indexOf(":")) : "";
        const allowed = await this._allowedModelProviderIds(sessionId);
        if (!ref || (options?.requireQualified && !provider) || (allowed && provider && !allowed.has(provider))) {
            throw new Error(`Unknown model "${ref}". Call list_available_models and choose an exact provider:model value.`);
        }
        const normalized = this.normalizeModelRef(ref, options);
        if (!normalized) {
            if (this._modelListUnavailable) throw new ModelListUnavailableError();
            throw new Error(`Unknown model "${ref}". Call list_available_models and choose an exact provider:model value.`);
        }
        return normalized;
    }

    /**
     * Normalize a model reference against the configured registry.
     * Throws for unknown models. When `requireQualified` is true, the caller
     * must provide the exact `provider:model` string rather than a bare alias.
     */
    normalizeModelRef(model?: string, options?: { requireQualified?: boolean }): string | undefined {
        const registry = this.workerDefaults.modelProviders;
        if (!registry) return model;

        const ref = model || registry.defaultModel;
        if (!ref) {
            // A failed refresh leaves no providers and no default: say that, not that the model is unknown (FU-10 keeps it closed).
            if (this._modelListUnavailable) throw new ModelListUnavailableError();
            if (model) {
                throw new Error(
                    `Unknown model "${model}". Call list_available_models and choose an exact configured provider:model value.`,
                );
            }
            throw new Error(
                "No default model is configured. Set defaultModel in model_providers.json or specify an explicit provider:model when creating the session.",
            );
        }

        const normalized = registry.normalize(ref);
        if (!normalized) {
            if (this._modelListUnavailable) throw new ModelListUnavailableError();
            throw new Error(
                `Unknown model "${ref}". Call list_available_models and choose an exact configured provider:model value.`,
            );
        }
        if (options?.requireQualified && ref !== normalized) {
            throw new Error(
                `Model "${ref}" is not allowed. Use the exact provider:model value returned by list_available_models, for example "${normalized}".`,
            );
        }
        return normalized;
    }

    resolveModelSwitchConfig(
        model: string,
        reasoningEffort?: import("./model-providers.js").ReasoningEffort | null,
        contextTier?: import("./model-providers.js").ContextTier | null,
    ): {
        model: string;
        reasoningEffort: import("./model-providers.js").ReasoningEffort | null;
        contextTier: import("./model-providers.js").ContextTier | null;
    } {
        const normalized = this.normalizeModelRef(model, { requireQualified: true });
        const descriptor = this.workerDefaults.modelProviders?.getDescriptor(normalized);
        if (reasoningEffort && !(descriptor?.supportedReasoningEfforts ?? []).includes(reasoningEffort)) {
            throw new Error(`Model ${normalized} does not support reasoning effort '${reasoningEffort}'`);
        }
        if (contextTier && !(descriptor?.supportedContextTiers ?? []).includes(contextTier)) {
            throw new Error(`Model ${normalized} does not support context tier '${contextTier}'`);
        }
        return {
            model: normalized!,
            reasoningEffort: reasoningEffort === undefined
                ? (descriptor?.defaultReasoningEffort ?? null)
                : reasoningEffort,
            contextTier: contextTier === undefined
                ? (descriptor?.defaultContextTier ?? null)
                : contextTier,
        };
    }

    async resolveModelSwitchConfigForSession(
        sessionId: string,
        model: string,
        reasoningEffort?: import("./model-providers.js").ReasoningEffort | null,
        contextTier?: import("./model-providers.js").ContextTier | null,
    ): Promise<{
        model: string;
        reasoningEffort?: import("./model-providers.js").ReasoningEffort | null;
        contextTier?: import("./model-providers.js").ContextTier | null;
    }> {
        const normalized = await this.normalizeModelRefForSession(
            sessionId, model, { requireQualified: true },
        );
        const descriptor = this.workerDefaults.modelProviders?.getDescriptor(normalized);
        const supportedEfforts = descriptor?.supportedReasoningEfforts ?? [];
        const supportedTiers = descriptor?.supportedContextTiers ?? [];
        if (reasoningEffort && !supportedEfforts.includes(reasoningEffort)) {
            throw new Error(`Model ${normalized} does not support reasoning effort '${reasoningEffort}'`);
        }
        if (contextTier && !supportedTiers.includes(contextTier)) {
            throw new Error(`Model ${normalized} does not support context tier '${contextTier}'`);
        }
        const current = this.sessionCatalog
            ? await this.sessionCatalog.getSession(sessionId)
            : null;
        if (this.sessionCatalog && !current) throw new Error(`Session ${sessionId} was not found.`);
        const currentEffort = current?.reasoningEffort as import("./model-providers.js").ReasoningEffort | null | undefined;
        const currentTier = current?.contextTier as import("./model-providers.js").ContextTier | null | undefined;
        const effortIsCompatible = currentEffort != null && supportedEfforts.includes(currentEffort);
        const tierIsCompatible = currentTier != null && supportedTiers.includes(currentTier);
        // A provider delete moved only the catalog row (CMS 0111); the orchestration
        // keeps the deleted model's settings for an omitted value. Send the catalog's.
        const sendsCatalogSettings = current?.modelResolutionSource === PROVIDER_REMOVED_MODEL_SOURCE;
        const result: {
            model: string;
            reasoningEffort?: import("./model-providers.js").ReasoningEffort | null;
            contextTier?: import("./model-providers.js").ContextTier | null;
        } = { model: normalized };
        if (reasoningEffort !== undefined) {
            result.reasoningEffort = reasoningEffort;
        } else if (currentEffort != null && !effortIsCompatible) {
            result.reasoningEffort = descriptor?.defaultReasoningEffort ?? null;
        } else if (!current && descriptor?.defaultReasoningEffort) {
            result.reasoningEffort = descriptor.defaultReasoningEffort;
        } else if (sendsCatalogSettings) {
            result.reasoningEffort = currentEffort ?? null;
        }
        if (contextTier !== undefined) {
            result.contextTier = contextTier;
        } else if (currentTier != null && !tierIsCompatible) {
            result.contextTier = descriptor?.defaultContextTier ?? null;
        } else if (!current && descriptor?.defaultContextTier) {
            result.contextTier = descriptor.defaultContextTier;
        } else if (sendsCatalogSettings) {
            result.contextTier = currentTier ?? null;
        }
        return result;
    }

    /**
     * Cached Copilot model catalogs for vision-capability lookups (5 min TTL),
     * keyed by client token key — capability entitlements are PER TOKEN
     * (per-user keys can differ from the deployment default), so one shared
     * cache would leak one identity's catalog onto another's sessions.
     */
    private modelCatalogCaches = new Map<string, { fetchedAt: number; models: Array<{ id: string; capabilities?: any }> }>();
    /**
     * Resolve whether a session's model can be shown images, plus the
     * provider's vision limits. `modelRef` is the session-config value
     * (qualified `provider:model`, bare, or undefined → worker default).
     *
     * When `opts.sessionId` is given, the catalog is consulted on the SAME
     * CopilotClient that serves that session's turns (per-user/system key
     * aware) — the only token whose entitlements matter, because it is the
     * one the image blobs ride out on. Without a sessionId (tests, generic
     * callers) the default-token client is used as before.
     *
     * `known: false` means the catalog had no entry (BYOK model, catalog
     * fetch failure, no usable client, …) — callers must treat that as "no
     * vision" and degrade gracefully rather than guessing.
     */
    private async _resolveVisionGitHubToken(
        sessionId: string | undefined,
        normalizedRef: string,
        restricted = false,
    ): Promise<string | undefined> {
        let resolvedProvider: ReturnType<ModelProviderRegistry["resolve"]> | undefined;
        try {
            resolvedProvider = normalizedRef ? this.workerDefaults.modelProviders?.resolve(normalizedRef) : undefined;
        } catch {
            resolvedProvider = undefined;
        }
        if (resolvedProvider?.type === "github" && resolvedProvider.githubToken) {
            return resolvedProvider.githubToken;
        }
        if (resolvedProvider && resolvedProvider.type !== "github") {
            return undefined;
        }
        if (sessionId && restricted) {
            // A session without the ambient provider: the owner's current key through its verified lineage, read as turn
            // start reads it. A warm route's token is not taken on its own; any failure refuses (never the worker's token).
            if (!this.sessionCatalog || !(resolvedProvider?.type === "github" || normalizedRef.startsWith("github-copilot:"))) {
                return undefined;
            }
            const lineage = await this._readTurnLineage(sessionId);
            return await this._resolveSessionGitHubToken(sessionId, {} as ManagedSessionConfig, normalizedRef,
                lineage.row ?? undefined, { owner: lineage.owner, identityRestricted: true });
        }
        if (sessionId) {
            const warmRouting = this.sessionModelRoutings.get(sessionId);
            if (warmRouting?.github?.capi?.enabled) {
                return warmRouting.github.token;
            }
            if (this.sessionCatalog && (resolvedProvider?.type === "github" || normalizedRef.startsWith("github-copilot:"))) {
                try {
                    return await this._resolveSessionGitHubToken(sessionId, {} as ManagedSessionConfig, normalizedRef);
                } catch {
                    return undefined;
                }
            }
        }
        return undefined;
    }

    /**
     * Whether the model-metadata lookup of a session runs without the ambient provider (an owner-bound identity). Only a
     * known ambient binding answers false: a warm session's own turn-start selection, else the selection turn start makes.
     * An identity that cannot be read, or is not registered, refuses (IdentitySessionError); it is never taken as default.
     */
    private async _visionIdentityRestricted(sessionId: string): Promise<boolean> {
        const warm = this.sessionConfigs.get(sessionId)?.identityRestricted;
        if (typeof warm === "boolean") return warm;
        try {
            return await this._identityRestrictedSession(sessionId);
        } catch (error) {
            if (error instanceof IdentitySessionError) throw error;
            throw new IdentitySessionError(
                `Session ${sessionId}: its identity could not be established, so its model details were not read; nothing was run.`,
                IDENTITY_LOOKUP_UNAVAILABLE, 503, isTransientCmsError(error));
        }
    }

    async getModelVisionInfo(modelRef?: string, opts?: { sessionId?: string; workspaceRoot?: string }): Promise<{
        modelId: string;
        known: boolean;
        vision: boolean;
        supportedMediaTypes?: string[];
        maxImages?: number;
        maxImageBytes?: number;
        lookupError?: string;
    }> {
        let sdkModelName = String(modelRef || "").trim();
        let normalizedRef = sdkModelName;
        // Hoisted out of the try: the declared-capability check below needs it.
        let descriptor: ReturnType<NonNullable<typeof this.workerDefaults.modelProviders>["getDescriptor"]> | undefined;
        try {
            const normalized = this.normalizeModelRef(modelRef || undefined);
            if (normalized) normalizedRef = normalized;
            descriptor = this.workerDefaults.modelProviders?.getDescriptor(normalized);
            if (descriptor?.modelName) sdkModelName = descriptor.modelName;
            else if (normalized) sdkModelName = normalized.includes(":") ? normalized.split(":").slice(1).join(":") : normalized;
        } catch {
            // Unknown ref — fall through with the raw name; the catalog lookup decides.
            if (sdkModelName.includes(":")) sdkModelName = sdkModelName.split(":").slice(1).join(":");
        }
        if (!sdkModelName) return { modelId: "", known: false, vision: false };

        // A DECLARED capability wins, and skips the catalog entirely.
        //
        // The catalog below is the Copilot model list. A BYOK model — Fireworks,
        // a local vLLM — is never in it, so the lookup returns no entry, this
        // function reports `vision: false`, and the attachment gate drops every
        // image before its bytes are fetched. No amount of catalog querying can
        // fix that; only the operator knows, and this is where they say so.
        //
        // Absent a declaration nothing changes: Copilot and Azure models keep
        // resolving from the catalog exactly as before, and an unknown model
        // still fails closed.
        if (descriptor?.vision) {
            const declared = descriptor.vision;
            return {
                modelId: sdkModelName,
                known: true,
                vision: true,
                ...(Array.isArray(declared.supportedMediaTypes) ? { supportedMediaTypes: declared.supportedMediaTypes } : {}),
                ...(Number.isFinite(declared.maxImages) ? { maxImages: Number(declared.maxImages) } : {}),
                ...(Number.isFinite(declared.maxImageBytes) ? { maxImageBytes: Number(declared.maxImageBytes) } : {}),
            };
        }

        // Consult the catalog using the session's own credential:
        // 1. its warm client;
        // 2. the pooled client of its recorded key (or, on a cold worker, the
        //    credential + workspace-root key that getOrCreate will resolve);
        // 3. if no client is pooled at that key yet, any already-started pooled
        //    client with the exact same credential and transport, avoiding an
        //    unnecessary runtime start when another workspace root is already up;
        // 4. otherwise create and start the client at the resolved key so
        //    getOrCreate reuses it.
        // On SDK 1, each GitHub token owns its own client. On SDK 2, sessions
        // share one pooled client; a session with a token distinct from the
        // worker default queries `client.rpc.models.list({ gitHubToken })` and
        // caches under a digest of that token so accounts never mix.
        let client: CopilotClient | undefined;
        let poolKey = "";
        let resolvedSessionToken: string | undefined;
        let sessionTokenResolved = false;
        const getSessionToken = async (): Promise<string | undefined> => {
            if (!sessionTokenResolved) {
                resolvedSessionToken = await this._resolveVisionGitHubToken(opts?.sessionId, normalizedRef);
                sessionTokenResolved = true;
            }
            return resolvedSessionToken;
        };
        // A session without the ambient provider never reads the catalog on the worker's credential, client or cache:
        // its own token is resolved first (a refusal propagates), and with none the Copilot catalog is not read at all.
        const restricted = opts?.sessionId ? await this._visionIdentityRestricted(opts.sessionId) : false;
        if (restricted) {
            resolvedSessionToken = await this._resolveVisionGitHubToken(opts!.sessionId, normalizedRef, true);
            sessionTokenResolved = true;
            if (!resolvedSessionToken) return { modelId: sdkModelName, known: false, vision: false };
        }

        if (opts?.sessionId) {
            let key = this.sessionClientKeys.get(opts.sessionId);
            const warm = this.warmSessionClients.get(opts.sessionId);
            const warmKey = warm && !this.runtimeMonitor.isLost(warm) && !this.retiringClients.has(warm)
                ? this._poolKeyOf(warm, key)
                : undefined;
            if (warmKey !== undefined) {
                client = warm;
                key = warmKey;
            }
            // An SDK 1 client is bound to one token: one recorded for another token is not this session's credential now.
            if (restricted && key != null) {
                const recorded = this._parsePoolKey(key);
                if (recorded.sdkVersion !== "v2" && recorded.token !== resolvedSessionToken) {
                    client = undefined;
                    key = undefined;
                }
            }
            // A key kept from an earlier turn names the integration id of the
            // model the session had then. When the requested model's type now
            // names another id (after a catalog change or a model switch), the
            // key is rebuilt below from the current transport and credential,
            // so the lookup never reads models through the wrong runtime.
            let recordedRoot: string | undefined;
            if (key != null && !client) {
                const recorded = this._parsePoolKey(key);
                const current = this._copilotIntegrationFor(normalizedRef);
                const recordedId = recorded.byokOpenAi ? undefined : recorded.copilotIntegrationId;
                const recordedType = recorded.byokOpenAi ? undefined : recorded.copilotIntegrationTypeId;
                if (current && ((recordedId ?? "") !== (current.id ?? "") || (recordedType ?? "") !== (current.typeId ?? ""))) {
                    recordedRoot = recorded.workspaceRoot;
                    key = undefined;
                }
            }
            if (key == null || (!client && opts.workspaceRoot && !this._lookupPooledClient(key))) {
                const token = (await getSessionToken()) || "";
                let byokOpenAi = false;
                try {
                    byokOpenAi = needsByokRequestCompatibility(this._resolveProviderConfig(normalizedRef).provider);
                } catch {
                    byokOpenAi = false;
                }
                const workspaceRoot = opts.workspaceRoot || this._workspaceRootForSession(opts.sessionId) || recordedRoot;
                const visionSdkVersion: CopilotSdkVersion = await this.resolveSdkVersionForActivity(opts.sessionId);
                const integration = byokOpenAi ? undefined : this._copilotIntegrationFor(normalizedRef);
                key = this._buildPoolKey({
                    sdkVersion: visionSdkVersion,
                    byokOpenAi,
                    token,
                    copilotIntegrationId: integration?.id,
                    copilotIntegrationTypeId: integration?.typeId,
                    workspaceRoot,
                });
            }
            poolKey = key;
            if (!client) {
                const pooled = this._lookupPooledClient(key);
                if (pooled) {
                    client = pooled;
                    poolKey = this._poolKeyOf(client, key) ?? key;
                } else {
                    const sameCred = restricted ? undefined : this._findStartedClientForCredential(key, Date.now());
                    if (sameCred) {
                        client = sameCred.client;
                        poolKey = sameCred.key;
                    } else {
                        try {
                            client = await this.ensureClientForKey(key);
                            while (this.retiringClients.has(client)) client = await this.ensureClientForKey(key);
                            poolKey = this._poolKeyOf(client, key) ?? key;
                        } catch (err: unknown) {
                            const message = err instanceof Error ? err.message : String(err);
                            console.warn(
                                `[SessionManager] getModelVisionInfo failed to prepare client for "${sdkModelName}"`
                                + ` (session=${opts.sessionId}): ${message}`,
                            );
                            return { modelId: sdkModelName, known: false, vision: false, lookupError: message };
                        }
                    }
                }
            }
        } else {
            client = this.client;
        }
        if (!client) {
            const message = "No Copilot client available to read model list";
            console.warn(
                `[SessionManager] getModelVisionInfo failed for "${sdkModelName}"`
                + (opts?.sessionId ? ` (session=${opts.sessionId})` : "")
                + `: ${message}`,
            );
            return { modelId: sdkModelName, known: false, vision: false, lookupError: message };
        }

        const isV2 = this._parsePoolKey(poolKey).sdkVersion === "v2" || isCopilotClientV2(client);
        const defaultToken = this._resolveDefaultGitHubToken() || "";
        const sessionToken = isV2 ? ((await getSessionToken()) || "") : "";
        if (restricted && (isV2 ? !sessionToken : this._parsePoolKey(poolKey).token !== resolvedSessionToken)) {
            throw new IdentitySessionError(
                `Session ${opts?.sessionId}: no model credential of its own was selected for its model details; nothing was run.`,
                IDENTITY_LOOKUP_UNAVAILABLE, 503);
        }
        // A restricted session lists on its own token even when it equals the worker's, so it never reads the default cache.
        const hasDistinctSessionToken = Boolean(sessionToken && (restricted || sessionToken !== defaultToken));
        const cacheKey = isV2 && hasDistinctSessionToken
            ? `${poolKey}\0tok:${createHash("sha256").update(sessionToken).digest("hex")}`
            : poolKey;

        const now = Date.now();
        let cache = this.modelCatalogCaches.get(cacheKey);
        if (!cache || now - cache.fetchedAt > 5 * 60 * 1000) {
            // Held while the runtime starts and the catalog is read, so the idle stop cannot stop it (#331).
            const releaseClient = this._leaseClient(client);
            try {
                // A pooled client is started by its first use; this lookup may be that use.
                await this._startClient(client);
                let models: unknown;
                if (isV2 && hasDistinctSessionToken) {
                    const rpcModels = (client as any).rpc?.models;
                    if (typeof rpcModels?.list !== "function") {
                        throw new Error("Copilot SDK v2 client does not expose rpc.models.list for per-session GitHub token");
                    }
                    const result = await rpcModels.list({ gitHubToken: sessionToken });
                    models = result?.models;
                } else {
                    models = await client.listModels();
                }
                if (!Array.isArray(models)) {
                    throw new Error("Model list response did not contain a models array");
                }
                cache = { fetchedAt: now, models: models as any[] };
                this.modelCatalogCaches.set(cacheKey, cache);
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                console.warn(
                    `[SessionManager] getModelVisionInfo failed to read model list for "${sdkModelName}"`
                    + (opts?.sessionId ? ` (session=${opts.sessionId})` : "")
                    + `: ${message}`,
                );
                // Keep a stale cache if we have one; otherwise report lookup failure.
                if (!cache) return { modelId: sdkModelName, known: false, vision: false, lookupError: message };
            } finally {
                releaseClient();
            }
        }
        const entry = cache.models.find((m) => m?.id === sdkModelName)
            ?? cache.models.find((m) => String(m?.id || "").toLowerCase() === sdkModelName.toLowerCase());
        if (!entry) return { modelId: sdkModelName, known: false, vision: false };
        const caps = (entry as any).capabilities;
        const visionLimits = caps?.limits?.vision;
        return {
            modelId: sdkModelName,
            known: true,
            vision: Boolean(caps?.supports?.vision),
            ...(Array.isArray(visionLimits?.supported_media_types) ? { supportedMediaTypes: visionLimits.supported_media_types } : {}),
            ...(Number.isFinite(visionLimits?.max_prompt_images) ? { maxImages: Number(visionLimits.max_prompt_images) } : {}),
            ...(Number.isFinite(visionLimits?.max_prompt_image_size) ? { maxImageBytes: Number(visionLimits.max_prompt_image_size) } : {}),
        };
    }

    /**
     * Set the worker-level tool registry. Called by PilotSwarmWorker.
     *
     * `opts.byPackage` carries each agent package's own tool map so a session
     * bound to a package copy resolves colliding tool names to ITS copy's
     * handler. `opts.staticNames` marks deployment-registered tools, which win
     * every collision (a package must not shadow deployment code).
     */
    setToolRegistry(
        registry: Map<string, Tool<any>>,
        opts?: { byPackage?: Map<string, Map<string, Tool<any>>>; staticNames?: Set<string> },
    ): void {
        this.toolRegistry = registry;
        this.packageToolRegistry = opts?.byPackage ?? null;
        this.staticToolNames = opts?.staticNames ?? null;
        // Remember ownership after removal as well: a stale application-supplied
        // handler must not become an ordinary tool when its package disappears.
        for (const tools of this.packageToolRegistry?.values() ?? []) {
            for (const name of tools.keys()) this.packageToolNames.add(name);
        }
    }

    /** Set the cluster facts store for always-on facts tools. */
    setFactStore(factStore: FactStore | null): void {
        this.factStore = factStore;
    }

    /** Set the optional graph store (07 D2). `null`/absent ⇒ no graph tools. */
    setGraphStore(graphStore: GraphStore | null): void {
        this.graphStore = graphStore;
    }

    /** Set the CMS catalog for always-on inspect tools (e.g. read_agent_events). */
    setSessionCatalog(catalog: SessionCatalog | null): void {
        this.sessionCatalog = catalog;
    }

    setWorkspaceProvider(provider: WorkspaceProvider | null, workerNodeId?: string): void {
        this.workspaceProvider = provider;
        if (workerNodeId) this.workspaceWorkerNodeId = workerNodeId;
    }

    getWorkspaceProvider(): WorkspaceProvider | null {
        return this.workspaceProvider;
    }

    setToolsSandboxExtensions(
        providerRegistry: ToolsSandboxProviderRegistry,
        adminRegistry?: AdminContributionRegistry,
    ): void {
        this.toolsSandboxProviderRegistry = providerRegistry;
        if (adminRegistry) this.adminContributionRegistry = adminRegistry;
    }

    /**
     * Read dynamically from the worker's provider registry at
     * session-open time (after startup registration closes) so providers registered
     * via `registerToolsSandboxProvider` before `worker.start()` are always seen.
     */
    private _hasManagedToolsSandboxProvider(): boolean {
        return this.toolsSandboxProviderRegistry
            .listProviders()
            .some((provider) => provider.id !== NULL_TOOLS_SANDBOX_PROVIDER_ID);
    }

    /** Sandbox tools need a provider and the owner's "Tool sandboxes" flag. A sandboxed session always has them. */
    private _offersToolsSandboxes(owner: FeatureOwner | null | undefined, kind: string | null | undefined): boolean {
        return kind === "dedicated" || kind === "shared"
            || (this._hasManagedToolsSandboxProvider()
                && this.featureFlags?.resolve(TOOLS_SANDBOX_FEATURE, owner, { fallback: false }).enabled === true);
    }

    private async _resolveToolsSandboxCaller(
        sessionId: string,
        opts: { allowAdmin?: boolean } = {},
    ): Promise<ToolsSandboxCallerPrincipal> {
        const row = await this.sessionCatalog?.getSession(sessionId);
        const owner = row?.owner ?? (this.sessionCatalog
            ? await resolveEffectiveSpawnOwner((id) => this.sessionCatalog!.getSession(id), sessionId).catch(() => null)
            : null);
        const isSystemPrincipal = Boolean(
            owner
            && owner.provider === SYSTEM_USER_PRINCIPAL.provider
            && owner.subject === SYSTEM_USER_PRINCIPAL.subject,
        );
        if (!owner?.provider || !owner.subject || row?.isSystem === true || isSystemPrincipal) {
            throw Object.assign(new Error("ToolsSandbox operations require an authenticated human session owner."), {
                code: "PORTAL_AUTH_REQUIRED",
                status: 401,
            });
        }
        const isAdmin = opts.allowAdmin === true ? await this._resolveOwnerIsAdmin(owner) : false;
        return {
            provider: owner.provider,
            subject: owner.subject,
            ...(owner.email ? { email: owner.email } : {}),
            displayName: owner.displayName ?? null,
            isAdmin,
            adminScope: this.adminScope,
            roles: isAdmin ? ["admin"] : ["user"],
        };
    }

    /** Session turn control: set by the worker after it starts the hub. */
    setTurnControlHub(hub: import("./turn-control.js").TurnControlHub | null): void {
        this.turnControlHub = hub;
    }

    /** The worker's hub for activity registration, or null when unavailable. */
    getTurnControlHub(): import("./turn-control.js").TurnControlHub | null {
        return this.turnControlHub;
    }

    /**
     * The worker's Decision host (provider store, provider-type catalog, provider factory) for the agent `decide` tool.
     * Without one the tool is never declared.
     */
    setDecideToolHost(host: DecideToolHost | null): void {
        this.decideToolHost = host;
        this.decideCatalogReader = host ? createDecisionCatalogReader(host) : null;
    }

    setFeatureFlagCache(cache: FeatureFlagCache | null): void {
        this.unsubscribeFeatureFlags?.();
        this.featureFlags = cache;
        this.unsubscribeFeatureFlags = cache?.onChange(() => {
            for (const managed of this.sessions.values()) managed.refreshNativeFeaturePolicy();
        }) ?? null;
        for (const managed of this.sessions.values()) managed.refreshNativeFeaturePolicy();
    }

    /** The worker's feature flag cache, or null when the worker has no CMS. */
    getFeatureFlagCache(): FeatureFlagCache | null {
        return this.featureFlags;
    }

    /**
     * Hot-swap the model-provider registry after a config-file change on
     * disk (ConfigMap update). Applies to all subsequent model resolution;
     * live warm sessions keep their bound client until their next
     * getOrCreate re-resolves.
     */
    /**
     * The worker's provider-type catalog (model_providers types, keyed by type id), as the worker loads or reloads it.
     * The runtime registry (setModelProviders) is keyed by provider instance instead.
     */
    setModelProviderTypes(types: import("./model-providers.js").ModelProviderRegistry | null): void {
        this.modelProviderTypes = types;
    }

    setModelProviders(registry: import("./model-providers.js").ModelProviderRegistry | null,
        options?: { unavailable?: boolean }): void {
        this.workerDefaults.modelProviders = registry ?? undefined;
        this._modelListUnavailable = options?.unavailable === true;
    }

    /**
     * Whether the last provider-registry refresh failed (the worker then set a registry with no providers, so a turn fails
     * closed; FU-10). While it is, a model that does not resolve is reported as the model list not loaded, retryably,
     * instead of an unknown model.
     */
    get modelListUnavailable(): boolean {
        return this._modelListUnavailable;
    }

    setModelProvidersRefresher(refresh: (() => Promise<void>) | null): void {
        this._refreshModelProviders = refresh;
    }

    async refreshModelProviders(): Promise<void> {
        await this._refreshModelProviders?.();
    }

    /** Set the duroxide client for tuner-only inspect tools. */
    setDuroxideClient(client: any): void {
        this._duroxideClient = client;
    }

    /** Set the lineage lookup for ancestor/descendant facts access. */
    setLineageSessionLookup(fn: ((sessionId: string) => Promise<string[]>) | null): void {
        this._getLineageSessionIds = fn;
    }

    /** @deprecated Use setLineageSessionLookup. */
    setDescendantSessionLookup(fn: ((sessionId: string) => Promise<string[]>) | null): void {
        this.setLineageSessionLookup(fn);
    }

    /** Resolve the Copilot SDK version for a session/owner using the worker's feature-flag cache. */
    resolveSdkVersion(
        opts: { explicit?: CopilotSdkVersion | null; owner?: FeatureOwner | null; ignoreEnvOverride?: boolean } = {},
    ): CopilotSdkVersion {
        return resolveCopilotSdkVersion({
            explicit: opts.explicit ?? null,
            cache: this.featureFlags ?? null,
            owner: opts.owner ?? null,
            ignoreEnvOverride: opts.ignoreEnvOverride === true,
        });
    }

    /** Resolve the Copilot SDK version for a one-shot activity (summarizeSession, runRegenDistill). */
    async resolveSdkVersionForActivity(sessionId?: string): Promise<CopilotSdkVersion> {
        if (sessionId) {
            const cfg = this.sessionConfigs.get(sessionId);
            if (cfg?.copilotSdkVersion === "v1" || cfg?.copilotSdkVersion === "v2") {
                return cfg.copilotSdkVersion;
            }
            const known = this.sessionSdkVersions.get(sessionId);
            let owner: FeatureOwner | null = cfg?.sessionOwner ?? null;
            // The owner matters only to the flag. Without a flag cache, or with
            // the worker's env override in force, no catalog read happens (as
            // before the flag), and the read never holds a one-shot past 5 s.
            const envOverride = cfg?.ignoreCopilotSdkEnvOverride === true ? undefined : parseCopilotSdkVersionEnv();
            if (!owner && this.sessionCatalog && this.featureFlags && !envOverride) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    const row: any = await Promise.race([
                        this.sessionCatalog.getSession(sessionId),
                        new Promise(resolve => { timer = setTimeout(() => resolve(null), ACTIVITY_OWNER_LOOKUP_TIMEOUT_MS); }),
                    ]);
                    if (row?.owner?.provider && row?.owner?.subject) {
                        owner = { provider: row.owner.provider, subject: row.owner.subject };
                    }
                } catch { /* best-effort */ } finally {
                    if (timer) clearTimeout(timer);
                }
            }
            if (owner || this.featureFlags) {
                return this.resolveSdkVersion({
                    owner,
                    ignoreEnvOverride: cfg?.ignoreCopilotSdkEnvOverride === true,
                });
            }
            if (known) return known;
        }
        return this.resolveSdkVersion();
    }

    /**
     * Select a utility-tagged model (e.g. for title summarization or distillation)
     * from a model list returned by `client.listModels()`.
     */
    selectUtilityModelFromList<T extends { id?: string; utility?: boolean }>(
        models: readonly T[] | null | undefined,
    ): T | undefined {
        return selectUtilityModel(models);
    }

    /**
     * Resolve a CAPI utility model id via `client.listModels()` and
     * {@link selectUtilityModel}. Checks any cached catalog first when no
     * explicit client is supplied.
     */
    async resolveCapiUtilityModel(client?: CopilotClient | null): Promise<string | undefined> {
        if (!client) {
            for (const cache of this.modelCatalogCaches.values()) {
                const cached = this.selectUtilityModelFromList(cache.models);
                if (cached?.id) return cached.id;
            }
        }
        const target = client ?? this.client;
        if (!target || typeof (target as any).listModels !== "function") return undefined;
        try {
            const models = await (target as any).listModels();
            return this.selectUtilityModelFromList(models as any[])?.id;
        } catch {
            return undefined;
        }
    }

    /**
     * Resolve the default model's SDK provider config.
     * Used by activities (e.g. summarizeSession) that need a lightweight LLM
     * without requiring a GitHub token.
     */
    resolveDefaultProvider(): { modelName: string; providerId?: string; sdkProvider: any; toolCatalog?: ToolCatalogCapability } | undefined {
        const registry = this.workerDefaults.modelProviders;
        if (!registry?.defaultModel) return undefined;
        const resolved = registry.resolve(registry.defaultModel);
        if (!resolved?.sdkProvider) return undefined;
        try {
            // The same treatment a real session gets. A workload-identity
            // provider carries no key, so without the callback this hands the
            // SDK a provider with no credential at all and every request 401s.
            return {
                modelName: resolved.modelName,
                providerId: resolved.providerId,
                sdkProvider: attachWorkloadIdentity(resolved),
                ...(resolved.toolCatalog ? { toolCatalog: resolved.toolCatalog } : {}),
            };
        } catch {
            // An unconfigured worker reports "no usable provider" here rather
            // than throwing into an activity that only wanted to write a
            // title; the session path still says exactly what is missing.
            return undefined;
        }
    }

    /**
     * Resolve an arbitrary model ref (or the deployment default) to ephemeral
     * SDK session options. Null when the ref doesn't resolve — the regen
     * distiller walks its fallback chain on that (a dead session model must
     * not block the regeneration that exists to escape it).
     */
    resolveModelSessionOptions(ref?: string): { model?: string; providerId?: string; provider?: unknown; gitHubToken?: string; copilotIntegrationId?: string; toolCatalog?: ToolCatalogCapability } | null {
        const registry = this.workerDefaults.modelProviders;
        if (!registry) {
            return this.githubToken ? { gitHubToken: this.githubToken } : null;
        }
        const target = ref ?? registry.defaultModel;
        if (!target) return this.githubToken ? { gitHubToken: this.githubToken } : null;
        try {
            const resolved = registry.resolve(target);
            if (!resolved) return null;
            // attachWorkloadIdentity throws on an unconfigured worker; the
            // catch below turns that into null, which is the "does not
            // resolve" answer this returns for any other unusable model.
            if (resolved.sdkProvider) {
                return {
                    model: resolved.modelName,
                    providerId: resolved.providerId,
                    provider: attachWorkloadIdentity(resolved),
                    ...(resolved.toolCatalog ? { toolCatalog: resolved.toolCatalog } : {}),
                };
            }
            if (resolved.githubToken) {
                return {
                    model: resolved.modelName,
                    providerId: resolved.providerId,
                    gitHubToken: resolved.githubToken,
                    ...(resolved.copilotIntegrationId ? { copilotIntegrationId: resolved.copilotIntegrationId } : {}),
                };
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * The pooled CopilotClient for this token, transport, workspace root, and SDK version.
     * It may not be started yet: create and resume sessions on it through
     * `_createCopilotSession` / `_resumeCopilotSession`.
     */
    private _resolveDefaultGitHubToken(): string | undefined {
        if (this.githubToken) return this.githubToken;
        if (this.workerDefaults.modelProviders) {
            for (const p of this.workerDefaults.modelProviders.allProviders) {
                if (p.type === "github" && p.models.length > 0) {
                    const firstModel = typeof p.models[0] === "string" ? p.models[0] : p.models[0].name;
                    const resolved = this.workerDefaults.modelProviders.resolve(`${p.id}:${firstModel}`);
                    return resolved?.githubToken;
                }
            }
        }
        return undefined;
    }

    private _parsePoolKey(key: string): {
        sdkVersion: CopilotSdkVersion;
        byokOpenAi: boolean;
        token: string | undefined;
        workspaceRoot: string | undefined;
        copilotIntegrationId: string | undefined;
        copilotIntegrationTypeId: string | undefined;
    } {
        const sdkVersion: CopilotSdkVersion = key.startsWith(COPILOT_V2_CLIENT_PREFIX) ? "v2" : "v1";
        const withoutSdk = sdkVersion === "v2" ? key.slice(COPILOT_V2_CLIENT_PREFIX.length) : key;
        const rootAt = withoutSdk.indexOf(WORKSPACE_ROOT_CLIENT_SEPARATOR);
        const workspaceRoot = rootAt >= 0 ? withoutSdk.slice(rootAt + WORKSPACE_ROOT_CLIENT_SEPARATOR.length) || undefined : undefined;
        const beforeRoot = rootAt >= 0 ? withoutSdk.slice(0, rootAt) : withoutSdk;
        const typeAt = beforeRoot.indexOf(COPILOT_INTEGRATION_TYPE_CLIENT_SEPARATOR);
        const copilotIntegrationTypeId = typeAt >= 0
            ? beforeRoot.slice(typeAt + COPILOT_INTEGRATION_TYPE_CLIENT_SEPARATOR.length) || undefined
            : undefined;
        const beforeType = typeAt >= 0 ? beforeRoot.slice(0, typeAt) : beforeRoot;
        const integrationAt = beforeType.indexOf(COPILOT_INTEGRATION_CLIENT_SEPARATOR);
        const copilotIntegrationId = integrationAt >= 0
            ? beforeType.slice(integrationAt + COPILOT_INTEGRATION_CLIENT_SEPARATOR.length) || undefined
            : undefined;
        const base = integrationAt >= 0 ? beforeType.slice(0, integrationAt) : beforeType;
        const byokOpenAi = base.startsWith(BYOK_CLIENT_PREFIX);
        const token = (byokOpenAi ? base.slice(BYOK_CLIENT_PREFIX.length) : base) || undefined;
        return { sdkVersion, byokOpenAi, token, workspaceRoot, copilotIntegrationId, copilotIntegrationTypeId };
    }

    /**
     * The one place a pool key is spelled. v2 keys leave the token out: v2
     * sessions with different user tokens share a runtime process and carry
     * their token on the session options instead. The type part exists only
     * with an integration id.
     */
    private _buildPoolKey(parts: {
        sdkVersion: CopilotSdkVersion;
        byokOpenAi: boolean;
        token?: string;
        copilotIntegrationId?: string;
        copilotIntegrationTypeId?: string;
        workspaceRoot?: string;
    }): string {
        return (parts.sdkVersion === "v2" ? COPILOT_V2_CLIENT_PREFIX : "")
            + (parts.byokOpenAi ? BYOK_CLIENT_PREFIX : "")
            + (parts.sdkVersion === "v2" ? "" : (parts.token || ""))
            + (parts.copilotIntegrationId ? COPILOT_INTEGRATION_CLIENT_SEPARATOR + parts.copilotIntegrationId : "")
            + (parts.copilotIntegrationId && parts.copilotIntegrationTypeId
                ? COPILOT_INTEGRATION_TYPE_CLIENT_SEPARATOR + parts.copilotIntegrationTypeId
                : "")
            + (parts.workspaceRoot ? WORKSPACE_ROOT_CLIENT_SEPARATOR + parts.workspaceRoot : "");
    }

    private _lookupPooledClient(key: string): CopilotClient | undefined {
        const direct = this.clients.get(key);
        if (direct && !this.runtimeMonitor.isLost(direct) && !this.retiringClients.has(direct)) return direct;
        const parsed = this._parsePoolKey(key);
        const effectiveToken = parsed.sdkVersion === "v2" ? undefined : (parsed.token ?? this._resolveDefaultGitHubToken());
        const canonicalKey = this._buildPoolKey({ ...parsed, token: effectiveToken });
        if (canonicalKey === key) return undefined;
        const canonical = this.clients.get(canonicalKey);
        if (canonical && !this.runtimeMonitor.isLost(canonical) && !this.retiringClients.has(canonical)) return canonical;
        return undefined;
    }

    private _leasedPooledClientForSession(
        sessionId: string,
        preferredClient?: CopilotClient,
    ): { client: CopilotClient; release: () => void } | null {
        if (preferredClient && !this.runtimeMonitor.isLost(preferredClient) && !this.retiringClients.has(preferredClient) && this._isPooled(preferredClient)) {
            return { client: preferredClient, release: this._leaseClient(preferredClient) };
        }
        const key = this.sessionClientKeys.get(sessionId);
        const client = this._lookupPooledClient(key ?? "");
        return client ? { client, release: this._leaseClient(client) } : null;
    }

    private _workspaceRootForSession(sessionId: string): string | undefined {
        const cfg = this.sessionConfigs.get(sessionId) ?? this.clientSessionConfigs.get(sessionId);
        const cfgAttach = cfg?.workspace || cfg?.workspaceAttach?.homeIsWorkingFolder || cfg?.workspaceAttach?.managedSandboxPinned ? cfg.workspaceAttach : undefined;
        if (cfgAttach?.root) return cfgAttach.root;
        if (cfg?.workspace?.root) return cfg.workspace.root;
        return this.heldWorkspaceFolders(sessionId).find((folder) => !folder.attachment)?.root;
    }

    private _findStartedClientForCredential(key: string, now: number): { key: string; client: CopilotClient } | undefined {
        const target = this._parsePoolKey(key);
        const defaultToken = this._resolveDefaultGitHubToken() || "";
        const targetToken = target.token ?? defaultToken;
        let fallback: { key: string; client: CopilotClient } | undefined;
        for (const [pooledKey, pooled] of this.clients) {
            if (this.runtimeMonitor.isLost(pooled) || this.retiringClients.has(pooled)) continue;
            const started = typeof pooled.start !== "function" || this.pinnedClients.has(pooled) || this.startedClients.has(pooled);
            if (!started) continue;
            const parsed = this._parsePoolKey(pooledKey);
            if (parsed.sdkVersion !== target.sdkVersion) continue;
            if (parsed.byokOpenAi !== target.byokOpenAi) continue;
            if ((parsed.copilotIntegrationId ?? "") !== (target.copilotIntegrationId ?? "")) continue;
            if ((parsed.copilotIntegrationTypeId ?? "") !== (target.copilotIntegrationTypeId ?? "")) continue;
            if ((parsed.token ?? defaultToken) !== targetToken) continue;
            const cached = this.modelCatalogCaches.get(pooledKey);
            if (cached && now - cached.fetchedAt <= 5 * 60 * 1000) {
                return { key: pooledKey, client: pooled };
            }
            if (!fallback) fallback = { key: pooledKey, client: pooled };
        }
        return fallback;
    }

    private async ensureClient(
        tokenOverride?: string,
        byokOpenAi = false,
        workspaceRoot?: string,
        sdkVersion: CopilotSdkVersion = "v1",
        copilotIntegrationId?: string,
        copilotIntegrationTypeId?: string,
    ): Promise<CopilotClient> {
        // Resolve the effective token:
        // - On v1: explicit override > worker default > first registry github provider token
        //   (each per-user GitHub token gets its own pooled CopilotClient).
        // - On v2: omit per-session `tokenOverride` from the pool key so sessions with
        //   different user GitHub tokens share a single v2 copilot-runtime process;
        //   per-session `github.token` is passed on the session options instead.
        const defaultToken = this._resolveDefaultGitHubToken();
        const clientToken = sdkVersion === "v2" ? defaultToken : (tokenOverride || defaultToken);

        // A BYOK client never talks to the Copilot API as itself, so an
        // integration id has no meaning there and must not split the pool.
        const integrationId = byokOpenAi ? undefined : copilotIntegrationId;
        const clientKey = this._buildPoolKey({
            sdkVersion,
            byokOpenAi,
            token: clientToken,
            copilotIntegrationId: integrationId,
            copilotIntegrationTypeId: integrationId ? copilotIntegrationTypeId : undefined,
            workspaceRoot,
        });
        const existing = this.clients.get(clientKey);
        if (existing && !this.runtimeMonitor.isLost(existing)) return existing;
        if (existing) this._evictClient(existing);

        const created = createCopilotClient({
            ...(clientToken ? { githubToken: clientToken, gitHubToken: clientToken } : {}),
            logLevel: "error",
            // The Copilot CLI honors COPILOT_HOME (and only COPILOT_HOME) to decide
            // where to write per-session state. Passing `configDir` on SessionConfig
            // is inert for state placement (verified empirically against
            // @github/copilot 1.0.36). We export COPILOT_HOME here so the CLI's
            // ~/.copilot resolves to <sessionStateDir>/.., which keeps test isolation
            // honest and lets production deployments place session state on the
            // mounted emptyDir volume rather than the container's user home.
            //
            // All pooled CopilotClients share the same COPILOT_HOME; this is
            // safe because each session id is owned by a single client at any
            // moment (sessionClientKeys maps session_id -> pool key), and the
            // SessionManager destroys the warm handle on a client-key change before
            // the new client touches the same session id.
            env: {
                ...process.env,
                COPILOT_HOME: path.dirname(this.sessionStateDir),
                // Read by the Copilot runtime when it calls the Copilot API.
                // Only a client keyed by an integration id gets one.
                ...copilotIntegrationEnv(integrationId),
            },
        }, byokOpenAi ? { type: "openai" } : undefined, byokOpenAi ? (request, context, model) => {
            const config = context.sessionId ? this.sessionConfigs.get(context.sessionId) : undefined;
            if (!config) return undefined;
            // Policy lookup must never fail the model request itself: a model
            // removed by a catalog reload (or an unparsable URL) keeps the
            // catalog unchanged and lets the provider answer.
            try {
                const registry = this.workerDefaults.modelProviders;
                const descriptor = registry?.getDescriptor(this.normalizeModelRef(config.model));
                if (!descriptor?.toolCatalog || descriptor.modelName !== model) return undefined;
                const resolved = registry?.resolve(descriptor.qualifiedName);
                if (!resolved?.sdkProvider || !needsByokRequestCompatibility(resolved.sdkProvider)) return undefined;
                const provider = applyReasoningEffortToProviderConfig(resolved.sdkProvider, descriptor, config.reasoningEffort);
                const endpoint = new URL(provider.baseUrl);
                const target = new URL(request.url);
                if (target.origin !== endpoint.origin
                    || !target.pathname.startsWith(endpoint.pathname.replace(/\/+$/, "") + "/")) return undefined;
                return descriptor.toolCatalog;
            } catch {
                return undefined;
            }
        } : undefined, sdkVersion);
        this.clients.set(clientKey, created);
        this.stdioClients.add(created);
        // Its first user leases it before the next turn of the event loop; a
        // client nobody takes is stopped once idle like any other.
        this._noteClientMaybeIdle(created);
        return created;
    }

    /**
     * Start a pooled client. Concurrent callers share the start in progress
     * (see `clientStarts`).
     *
     * - Already connected: `start()` returns at once.
     * - The runtime exited after its start (issue 329): the client left the
     *   pool when it exited and is never started again, so a caller still
     *   holding it fails with a transport-loss error and the next lookup
     *   creates a fresh client. Restarting it in place would leave a runtime
     *   running outside the pool.
     * - A client whose runtime the monitor did not see (an injected test
     *   double) is restarted in place by `start()`, and concurrent callers
     *   share that restart.
     * - The start failed: the client leaves the pool, so the next call
     *   creates a fresh one.
     *
     * Returns null for an injected test stub that has no `start()`.
     */
    private _startClient(client: CopilotClient): Promise<void> | null {
        if (typeof client.start !== "function") return null;
        const inFlight = this.clientStarts.get(client);
        if (inFlight) return inFlight;
        const starting: Promise<void> = Promise.resolve()
            .then(() => {
                if (this.runtimeMonitor.isLost(client)) {
                    throw new Error(`${COPILOT_RUNTIME_EXIT_MARKER} before this request; its client is not started again: Connection is closed.`);
                }
                return this.runtimeMonitor.start(
                    client,
                    () => withoutWorkflowPackageCheck(() => client.start()),
                    { expectRuntime: this.stdioClients.has(client) },
                );
            })
            .then(() => { this.startedClients.add(client); })
            .catch((error: unknown) => {
                for (const [key, pooled] of this.clients) {
                    if (pooled === client) this.clients.delete(key);
                }
                this._clearClientIdle(client);
                // The start failed because the client's runtime exited (review S6): name it a transport loss, so the
                // turn takes the orchestration's connection-closed retry on a fresh client, not its generic retry.
                if (this.runtimeMonitor.isLost(client)) {
                    const message = error instanceof Error ? error.message : String(error);
                    const exit = this.runtimeMonitor.watch(client).exit();
                    throw new Error(transportLossMessage(exit && !message.includes(COPILOT_RUNTIME_EXIT_MARKER)
                        ? `${COPILOT_RUNTIME_EXIT_MARKER} during startup (${describeCopilotRuntimeExit(exit)}): ${message}`
                        : message));
                }
                throw error;
            })
            .finally(() => {
                if (this.clientStarts.get(client) === starting) this.clientStarts.delete(client);
            });
        this.clientStarts.set(client, starting);
        return starting;
    }

    /** Take every pool key of this client out of the pool. */
    private _evictClient(client: CopilotClient): void {
        for (const [key, pooled] of this.clients) {
            if (pooled === client) this.clients.delete(key);
        }
    }

    /**
     * The runtime of a pooled client exited without the manager stopping it
     * (issue 329), for example an OOM kill. The client leaves the pool at
     * once, so no session or catalog lookup reuses it, and it is force-stopped
     * so any request still waiting on its closed connection is rejected.
     * Sessions warm on it see `runtimeLost` and are dropped at their next use;
     * a turn running on it settles through its runtime watch.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla RtDie
    private _onRuntimeLost(client: CopilotClient, exit: CopilotRuntimeExit): void {
        const keys = [...this.clients].filter(([, pooled]) => pooled === client).length;
        const warm = [...this.sessions].filter(([, managed]) => this.runtimeClients.get(managed) === client);
        const inFlight = warm.filter(([, managed]) => managed.getActiveTurn() !== null).map(([id]) => id);
        const idle = warm.filter(([, managed]) => managed.getActiveTurn() === null).map(([id]) => id);
        const score = exit.oomScoreAdj !== undefined ? `, oom_score_adj ${exit.oomScoreAdj}` : "";
        console.warn(`[SessionManager] Copilot runtime exited ${exit.duringStartup ? "during startup" : "after startup"} `
            + `(${describeCopilotRuntimeExit(exit)}${score}); its client leaves the pool (${keys} key(s)) and is not reused. `
            + `In-flight turns: [${inFlight.join(", ")}]; idle warm sessions: [${idle.join(", ")}].`);
        // Issue 385: each session killed its own listed shells at the exit, or left them to its next kill, before this
        // (ManagedSession.bindRuntimeWatch).
        runtimeMetrics().copilotRuntime(exit.duringStartup ? "during_startup" : "after_startup");
        this._evictClient(client);
        // Out of the pool, it is never stopped for idleness: it is force-stopped here.
        this._clearClientIdle(client);
        if (typeof client.forceStop === "function") {
            void Promise.resolve().then(() => client.forceStop()).catch(() => {});
        }
    }

    /**
     * A stdio client started but the monitor bound no runtime to it (review
     * S7): Node's `child_process` diagnostics channel (experimental) or the
     * SDK's runtime arguments changed. Its runtime runs unwatched, so a death
     * waits for the inactivity watchdog as before issue 329. Warned once per
     * process and counted on every such client.
     */
    private _onRuntimeUnclaimed(): void {
        runtimeMetrics().copilotRuntime("unclaimed");
        if (runtimeUnclaimedWarned) return;
        runtimeUnclaimedWarned = true;
        console.warn("[SessionManager] A Copilot client started over stdio, but no runtime process was bound to it: "
            + "an unexpected runtime exit will not be detected until the turn inactivity watchdog. Check the Node "
            + "child_process diagnostics channel and the SDK's runtime spawn arguments (copilot-runtime-monitor.ts).");
    }

    /** Bind a warm session to the runtime of the client it was created or resumed on. */
    private _bindRuntimeWatch(managed: ManagedSession, client: CopilotClient): void {
        const sessionId = managed.sessionId;
        managed.bindRuntimeWatch(this.runtimeMonitor.watch(client), (shells, exit, { atExit, retryLater }) => {
            // A requested stop of a runtime that never listed a shell has nothing to report.
            if (shells.tracked === 0 && !shells.stale && shells.error === undefined && !shells.listed && exit.requested) return;
            // Review V-3: only an open handle has a later kill to retry its shells: its teardown (or, failing that, its
            // destroy), or a worker shutdown's own kill of the ones it listed.
            const retry: LostShellRetry = !retryLater ? "none" : this.shutdownHandles.has(managed) ? "shutdown" : "teardown";
            const what = atExit ? `Copilot runtime ${exit.requested ? "stopped" : "exited"}` : "after its Copilot runtime exited";
            emitSessionManagerTrace(sessionId, `${what}: ${describeLostRuntimeShells(shells, retry)}`,
                { level: lostRuntimeShellsLevel(shells) });
        });
        this.runtimeClients.set(managed, client);
    }

    /** `client.createSession`, after the client's shared start. */
    private _createCopilotSession(client: CopilotClient, config: any): Promise<CopilotSession> {
        const starting = this._startClient(client);
        return starting ? starting.then(() => (client as any).createSession(config)) : (client as any).createSession(config);
    }

    /** `client.resumeSession`, after the client's shared start. */
    private _resumeCopilotSession(
        client: CopilotClient,
        sessionId: string,
        config: any,
        sdkVersion: CopilotSdkVersion = "v1",
    ): Promise<CopilotSession> {
        // When resuming onto GitHub Copilot (CAPI) on SDK v2, clear any persisted BYOK
        // defaultProvider in events.jsonl so BYOK -> CAPI switches work cleanly.
        const resumeConfig = sdkVersion === "v2"
            && config?.github?.capi?.enabled === true
            && (!config.inference?.providers || config.inference.providers.length === 0)
            ? { ...config, inference: { ...(config.inference ?? {}), defaultProvider: null } }
            : config;
        const starting = this._startClient(client);
        return starting
            ? starting.then(() => (client as any).resumeSession(sessionId, resumeConfig))
            : (client as any).resumeSession(sessionId, resumeConfig);
    }

    // ─── Idle runtime stop (#331) ────────────────────────────

    /** The idle period before an unused pooled runtime is stopped; 0 when the stop is off. At most a timer's limit. */
    private get clientIdleStopMs(): number {
        const ms = this.workerDefaults.copilotClientIdleStopMs;
        // Node runs a longer timer after 1 ms (TimeoutOverflowWarning), which would stop every runtime once idle.
        return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_TIMER_DELAY_MS) : 0;
    }

    /** Hold `client` in use until the returned release runs. The release is idempotent. */
    private _leaseClient(client: CopilotClient): () => void {
        this.clientLeases.set(client, (this.clientLeases.get(client) ?? 0) + 1);
        this._clearClientIdle(client);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const left = (this.clientLeases.get(client) ?? 1) - 1;
            if (left > 0) this.clientLeases.set(client, left);
            else this.clientLeases.delete(client);
            this._noteClientMaybeIdle(client);
        };
    }

    /** Record a warm session and the client it runs on. A client it leaves may become idle. */
    private _setWarmSession(sessionId: string, managed: ManagedSession, client: CopilotClient): void {
        const previous = this.warmSessionClients.get(sessionId);
        this.sessions.set(sessionId, managed);
        this.warmSessionClients.set(sessionId, client);
        this._clearClientIdle(client);
        if (previous && previous !== client) this._noteClientMaybeIdle(previous);
    }

    /** True while a warm session runs on `client` or a short-lived user holds a lease on it. */
    private _clientInUse(client: CopilotClient): boolean {
        if ((this.clientLeases.get(client) ?? 0) > 0) return true;
        for (const bound of this.warmSessionClients.values()) {
            if (bound === client) return true;
        }
        return false;
    }

    private _clearClientIdle(client: CopilotClient): void {
        const timer = this.clientIdleTimers.get(client);
        if (timer) clearTimeout(timer);
        this.clientIdleTimers.delete(client);
        this.idleDueClients.delete(client);
    }

    private _isPooled(client: CopilotClient): boolean {
        for (const pooled of this.clients.values()) {
            if (pooled === client) return true;
        }
        return false;
    }

    /** A pool key of `client`, `preferred` when it maps to it; undefined when the client left the pool. */
    private _poolKeyOf(client: CopilotClient, preferred?: string): string | undefined {
        if (preferred !== undefined && this.clients.get(preferred) === client) return preferred;
        for (const [key, pooled] of this.clients) {
            if (pooled === client) return key;
        }
        return undefined;
    }

    /** Start `client`'s idle timer when it is pooled, stoppable, not caller-owned and unused. */
    private _noteClientMaybeIdle(client: CopilotClient | undefined): void {
        const ms = this.clientIdleStopMs;
        if (!ms || !client || typeof client.stop !== "function") return;
        if (this.pinnedClients.has(client) || this.retiringClients.has(client)) return;
        if (this.clientIdleTimers.has(client) || this.idleDueClients.has(client)) return;
        if (this._clientInUse(client) || !this._isPooled(client)) return;
        const timer = setTimeout(() => {
            if (this.clientIdleTimers.get(client) !== timer) return;
            this.clientIdleTimers.delete(client);
            this.idleDueClients.add(client);
            void this.stopIdleClients();
        }, ms);
        timer.unref?.();
        this.clientIdleTimers.set(client, timer);
    }

    /**
     * @internal Stop every pooled runtime whose idle period has passed and
     * that is still unused. Passes never overlap; a call during a pass runs
     * one more pass after it. Never rejects.
     */
    stopIdleClients(): Promise<void> {
        if (this.clientRetirement) {
            this.clientRetirementRequested = true;
            return this.clientRetirement;
        }
        const pass: Promise<void> = (async () => {
            do {
                this.clientRetirementRequested = false;
                await this._stopIdleClientsOnce();
            } while (this.clientRetirementRequested);
        })()
            .catch((error: unknown) => {
                console.warn(`[SessionManager] idle Copilot runtime stop failed: ${error instanceof Error ? error.message : String(error)}`);
            })
            .finally(() => {
                if (this.clientRetirement === pass) this.clientRetirement = null;
            });
        this.clientRetirement = pass;
        return pass;
    }

    private async _stopIdleClientsOnce(): Promise<void> {
        const stopping: CopilotClient[] = [];
        for (const client of [...this.idleDueClients]) {
            this.idleDueClients.delete(client);
            if (this.retiringClients.has(client) || this.pinnedClients.has(client) || this._clientInUse(client)) continue;
            if (this.clientStarts.has(client)) {
                // Still starting for a user that has not leased it yet: look again after another idle period.
                this._noteClientMaybeIdle(client);
                continue;
            }
            // Leave the pool first, in this synchronous step: from here on no
            // caller can take this client, and the next user of its key starts
            // a fresh one. Model catalog caches stay; they are only caches.
            let pooled = false;
            for (const [key, value] of this.clients) {
                if (value !== client) continue;
                this.clients.delete(key);
                pooled = true;
            }
            if (!pooled) continue;
            this.retiringClients.add(client);
            stopping.push(client);
        }
        if (stopping.length === 0) return;
        console.log(`[SessionManager] stopping ${stopping.length} idle Copilot runtime(s) after ${this.clientIdleStopMs} ms with no sessions`);
        await Promise.all(stopping.map(client => this._stopClient(client)));
    }

    /**
     * Stop a client, forcing its local process to stop when stop() fails or is late. Never throws. Its runtime's exit
     * is expected, so the runtime monitor does not report it as a lost runtime (issue 329).
     */
    private _stopClient(client: CopilotClient): Promise<void> {
        this.runtimeMonitor.markStopping(client);
        return stopCopilotClient(client, COPILOT_CLIENT_SHUTDOWN_TIMEOUT_MS, "[SessionManager]");
    }

    /** The client for `sessionId`'s key, leased so the idle stop cannot stop it while the caller uses it. */
    private async _leasedClientForSession(sessionId: string): Promise<{ client: CopilotClient; release: () => void }> {
        let client = await this._ensureClientForSession(sessionId);
        while (this.retiringClients.has(client)) client = await this._ensureClientForSession(sessionId);
        return { client, release: this._leaseClient(client) };
    }

    /**
     * Whether `client`'s runtime is running, after any start in progress. A
     * pooled client that never started (a fresh one after an idle stop) holds
     * no session, so a reset skips its delete; the files go regardless.
     */
    private async _clientStarted(client: CopilotClient): Promise<boolean> {
        if (typeof client.start !== "function" || this.pinnedClients.has(client)) return true;
        await this.clientStarts.get(client)?.catch(() => {});
        return this.startedClients.has(client) && !this.runtimeMonitor.isLost(client);
    }

    /**
     * Return the GitHub Copilot token that should back the CopilotClient
     * used to resume/create the given session id. Resolution order:
     *
     *   1. Per-user override on the session's owner row in CMS
     *      (`users.github_copilot_key`). Only applied when the session's
     *      effective model resolves to a `type=github` provider — for
     *      BYOK Anthropic/OpenAI sessions the SDK never reads the token
     *      so there is no point spinning up a per-user CLI process.
     *   2. Worker-default resolution (constructor token > registry).
     *
     * Returns `undefined` to mean "use the worker default", which is the
     * shape `ensureClient` already understands.
     */
    private async _resolveSessionGitHubToken(
        sessionId: string,
        config: ManagedSessionConfig,
        effectiveModel: string,
        preloadedRow?: any,
        lineage?: { owner: UserPrincipal | null; identityRestricted: boolean },
    ): Promise<string | undefined> {
        if (!this.sessionCatalog) return undefined;

        const registry = this.workerDefaults.modelProviders;
        if (!registry || !effectiveModel) return undefined;
        const resolved = registry.resolve(effectiveModel);
        const legacyGithubReference = effectiveModel.startsWith("github-copilot:");
        if (resolved && resolved.type !== "github") return undefined;
        if (!resolved && !legacyGithubReference) return undefined;
        // A runtime provider instance owns its credential. The legacy user
        // column is consulted only for pre-migration github-copilot:* rows;
        // otherwise it could silently replace a personal provider's own key.
        if (resolved?.type === "github" && resolved.githubToken) return resolved.githubToken;

        // A row or key read that fails never falls back to the worker's default token: the turn is refused.
        let row: any = preloadedRow ?? null;
        if (!row) {
            try {
                row = await this.sessionCatalog.getSession(sessionId);
            } catch (error) {
                throw identityLineageLookupRefusal(sessionId, error);
            }
        }
        // Ownerless system sessions act as the first-class SYSTEM user for
        // credential purposes: an admin-stored System key (Admin Console →
        // "Store as System key") resolves through the same per-user path.
        // A row without an owner takes its lineage's owner (turn start resolved it).
        const owner = row?.owner?.provider && row?.owner?.subject ? row.owner : lineage?.owner ?? null;
        const principal = owner?.provider && owner?.subject
            ? {
                provider: owner.provider,
                subject: owner.subject,
                email: owner.email ?? null,
                displayName: owner.displayName ?? null,
            }
            : (row?.isSystem ? SYSTEM_USER_PRINCIPAL : null);
        if (!principal) {
            // An owner-bound session always has an owner: without one it never runs on the worker's default token.
            if (lineage?.identityRestricted) {
                throw new IdentitySessionError(`Session ${sessionId}: its owner could not be established, so it cannot run with this identity; nothing was run.`,
                    IDENTITY_LOOKUP_UNAVAILABLE, 503);
            }
            return undefined;
        }

        let userKey: string | null;
        try {
            userKey = await this.sessionCatalog.getUserGitHubCopilotKey(principal);
        } catch (error) {
            throw new IdentitySessionError(`Session ${sessionId}: its owner's model credential could not be read; nothing was run.`,
                IDENTITY_LOOKUP_UNAVAILABLE, 503, isTransientCmsError(error));
        }
        // A session without the ambient provider never runs on the worker's default token: no stored key refuses.
        if (lineage?.identityRestricted && (typeof userKey !== "string" || userKey.length === 0)) {
            throw new IdentitySessionError(
                `Session ${sessionId}: its owner has no GitHub Copilot key stored, so it cannot run with this identity; nothing was run. `
                + "Set your per-user GitHub Copilot key in Admin, then try again.",
                GHCP_KEY_MISSING, 400);
        }
        return userKey ?? undefined;
    }

    /**
     * Resolve a pool key without ever passing its transport namespace as an
     * authentication token. Shared by catalog lookups and session teardown.
     */
    private async ensureClientForKey(key: string): Promise<CopilotClient> {
        const cached = this.clients.get(key);
        if (cached && !this.runtimeMonitor.isLost(cached)) return cached;
        if (cached) this._evictClient(cached);
        const { sdkVersion, byokOpenAi, token, workspaceRoot, copilotIntegrationId, copilotIntegrationTypeId } = this._parsePoolKey(key);
        return this.ensureClient(token, byokOpenAi, workspaceRoot, sdkVersion, copilotIntegrationId, copilotIntegrationTypeId);
    }

    private async _ensureClientForSession(sessionId: string): Promise<CopilotClient> {
        const key = this.sessionClientKeys.get(sessionId);
        return key != null ? this.ensureClientForKey(key) : this.ensureClient();
    }

    private _missingSessionStateError(sessionId: string, turnIndex: number, detail?: string): Error {
        const suffix = detail ? ` ${detail}` : "";
        return new Error(
            `${SESSION_STATE_MISSING_PREFIX} turn ${turnIndex} expected resumable Copilot session state for ${sessionId}, ` +
            `but none was found in memory, on disk, or in the session store.${suffix}`,
        );
    }

    private async _deleteSessionFromPooledClient(
        sessionId: string,
        warmClient: CopilotClient | undefined,
        reason: string,
        deadline: number,
    ): Promise<void> {
        const leased = this._leasedPooledClientForSession(sessionId, warmClient);
        if (!leased) return;
        try {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                emitSessionManagerTrace(sessionId, `deleteSession before ${reason} skipped: teardown deadline already expired`, { level: "warn" });
                return;
            }
            const deleting = (async () => {
                if (await this._clientStarted(leased.client)) {
                    await leased.client.deleteSession(sessionId);
                }
            })();
            try {
                await withWorkspaceDeadline(deleting, "deleteSession", remaining);
            } catch (error: unknown) {
                deleting.catch(() => {});
                emitSessionManagerTrace(sessionId, `deleteSession before ${reason} not confirmed: ${normalizeError(error).message}`, { level: "warn" });
            }
        } finally {
            leased.release();
        }
    }

    private async _resetSessionState(sessionId: string): Promise<void> {
        const deadline = Date.now() + WORKSPACE_RELEASE_DEADLINE_MS;
        const existing = this.sessions.get(sessionId);
        const warmClient = this.warmSessionClients.get(sessionId);
        if (existing) {
            await this._cancelAndDisconnect(sessionId, existing, "a state reset", WORKSPACE_RELEASE_DEADLINE_MS);
            this._forgetWarmSession(sessionId);
        }

        await this._deleteSessionFromPooledClient(sessionId, warmClient, "a state reset", deadline);

        // After we drop the session state we no longer remember which
        // CopilotClient (= which token) it was bound to; the next
        // getOrCreate will re-resolve.
        this.sessionClientKeys.delete(sessionId);
        this.sessionSdkVersions.delete(sessionId);
        this.sessionModelRoutings.delete(sessionId);

        // Issue 317: one rename, then the delete (session-store.ts discardLocalDir).
        await removeLocalSessionDir(this.sessionStateDir, sessionId);

        if (this.sessionStore) {
            try {
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, OpenFail, Lossy, LossyFail
                await this.sessionStore.delete(sessionId);
            } catch {}
        }
    }

    /**
     * Epoch-start reset (session regeneration): discard the warm handle, the
     * SDK's registration of the id, and the local dir — and clear ONLY the
     * current epoch's (empty or partial) store chain. Prior epochs' snapshots
     * and the legacy chain are never touched; they are the archive/rollback
     * record.
     */
    private async _resetSessionStateForEpoch(sessionId: string, epoch: number): Promise<void> {
        const deadline = Date.now() + WORKSPACE_RELEASE_DEADLINE_MS;
        const existing = this.sessions.get(sessionId);
        const warmClient = this.warmSessionClients.get(sessionId);
        if (existing) {
            await this._cancelAndDisconnect(sessionId, existing, "an epoch reset", WORKSPACE_RELEASE_DEADLINE_MS);
            this._forgetWarmSession(sessionId);
        }

        await this._deleteSessionFromPooledClient(sessionId, warmClient, "an epoch reset", deadline);

        this.sessionClientKeys.delete(sessionId);
        this.sessionSdkVersions.delete(sessionId);
        this.sessionModelRoutings.delete(sessionId);

        // Issue 317: one rename, then the delete (session-store.ts discardLocalDir).
        await removeLocalSessionDir(this.sessionStateDir, sessionId);

        if (this.sessionStore && epoch > 0) {
            try {
                await this.sessionStore.delete(sessionId, epoch);
            } catch {}
        }
    }

    private async _withSessionLock<T>(
        sessionId: string,
        operation: string,
        fn: () => Promise<T>,
        options?: { trace?: SessionTraceWriter },
    ): Promise<T> {
        const startedAt = Date.now();
        let backoffIndex = 0;
        let loggedFirstBackoff = false;

        while (true) {
            const currentLock = this.sessionLocks.get(sessionId);
            if (!currentLock) {
                let release!: () => void;
                const lock = new Promise<void>((resolve) => { release = resolve; });
                this.sessionLocks.set(sessionId, lock);
                try {
                    return await fn();
                } finally {
                    if (this.sessionLocks.get(sessionId) === lock) {
                        this.sessionLocks.delete(sessionId);
                    }
                    release();
                }
            }

            const waitedMs = Date.now() - startedAt;
            const remainingMs = SESSION_LOCK_MAX_WAIT_MS - waitedMs;
            if (remainingMs <= 0) {
                throw new SessionLockAcquireTimeoutError(sessionId, operation, SESSION_LOCK_MAX_WAIT_MS);
            }

            const configuredDelayMs = SESSION_LOCK_BACKOFF_MS[Math.min(backoffIndex, SESSION_LOCK_BACKOFF_MS.length - 1)];
            const delayMs = Math.min(configuredDelayMs, remainingMs);
            if (!loggedFirstBackoff) {
                loggedFirstBackoff = true;
                const message = `session lock busy for ${sessionId} during ${operation}; backing off for ${delayMs / 1000}s before retrying`;
                if (options?.trace) {
                    emitSessionManagerTrace(sessionId, message, { trace: options.trace, level: "warn" });
                }
                console.error(`[SessionManager] ${message}`);
            } else if (options?.trace) {
                emitSessionManagerTrace(
                    sessionId,
                    `session lock still busy during ${operation}; backing off for ${delayMs / 1000}s before retrying`,
                    { trace: options.trace },
                );
            }

            await Promise.race([
                currentLock.catch(() => undefined),
                sleep(delayMs),
            ]);
            backoffIndex += 1;
        }
    }

    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Take
    async withRunTurnLock<T>(
        sessionId: string,
        operation: string,
        fn: () => Promise<T>,
        options?: { trace?: SessionTraceWriter },
    ): Promise<T> {
        this.sessionLastTouchedAt.set(sessionId, Date.now());
        try {
            return await this._withSessionLock(sessionId, operation, fn, options);
        } finally {
            this.sessionLastTouchedAt.set(sessionId, Date.now());
        }
    }

    /**
     * Autonomous eviction sweep (lifecycle protocol §3.4): local session
     * state is a cache. A session idle past `evictAfterMs` is reclaimed
     * without telling anyone — sessions with a committed snapshot marker
     * are simply destroyed + deleted (the store already holds their state;
     * the next runTurn self-validates and hydrates); unmarked (legacy)
     * sessions are dehydrated the old way so their only copy is preserved.
     * Returns the number of sessions reclaimed.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla IdleSweepLocalDelete, IdleSweepProbe, DrainStart, SweepDecide, SweepDeleteTear, ReapRoot
    async sweepIdleSessions(evictAfterMs: number): Promise<number> {
        if (!(evictAfterMs > 0)) return 0;
        const now = Date.now();
        // Only sessions THIS manager has actually served since boot are
        // eviction candidates. Stranger dirs on disk (leftovers from a
        // previous container life, or another embedded worker sharing the
        // sessionStateDir) must never be pushed to the store — a stale dir
        // dehydrated over a newer snapshot silently rolls the session back.
        const candidates = new Set<string>([
            ...this.sessions.keys(),
            ...this.sessionLastTouchedAt.keys(),
        ]);

        let reclaimed = 0;
        // Teardowns run side by side, a few at a time (review 377 SF-6): one hung CLI holds back only its own session.
        // Each still runs under its session lock, and a session another pass holds is skipped.
        const sweepOne = async (sessionId: string): Promise<void> => {
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
            if (this.sessionLocks.has(sessionId)) return; // busy — never race a turn
            const sessionDir = path.join(this.sessionStateDir, sessionId);
            const lastTouched = this.sessionLastTouchedAt.get(sessionId);
            if (lastTouched == null || now - lastTouched < evictAfterMs) return;
            if (this._drainKeepsCut(sessionId)) return;

            try {
                await this._withSessionLock(sessionId, "eviction", async () => {
                    // Re-check under the lock — a turn may have landed, or the drain may have begun. Review TH-10 (#382):
                    // this re-check, under the session lock and before any teardown await, is the sweep's linearization
                    // point for a cut session. One that passed it before the drain began may finish its eviction (and its
                    // workspace release) after the drain begins; one checked after that is kept.
                    const touched = this.sessionLastTouchedAt.get(sessionId);
                    if (touched != null && Date.now() - touched < evictAfterMs) return;
                    if (this._drainKeepsCut(sessionId)) return;
                    // Review MF-1 (#382): on a live worker a cut session is reclaimed like any other idle session: its
                    // workspace is released (which cancels its background shells), its handle destroyed and its dir
                    // deleted below, never published (_legacyPublishBlocker). Its mark is cleared only after that cleanup.
                    const dirExists = fs.existsSync(sessionDir);
                    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla IdleSweepLocalDelete, IdleSweepProbe, DrainStart
                    const committedMarker = dirExists ? readSnapshotMarker(sessionDir) : null;
                    const publishBlocker = dirExists && !committedMarker ? this._legacyPublishBlocker(sessionId) : null;
                    let probedHead: SnapshotProbe | null = null;
                    if (dirExists && !committedMarker && !publishBlocker && this.sessionStore && supportsVersionedSnapshots(this.sessionStore)) {
                        // Fail closed on probe errors (issue #317): an unknown store head
                        // must never fall through to legacy dehydrate or tear down local state.
                        // A blocked (dirty or cut) unmarked dir never uploads, so it needs no probe.
                        try {
                            // TLA+: docs/formal/session-orchestration/SnapshotStore.tla IdleSweepProbe, DrainStart
                            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
                            probedHead = await this.sessionStore.probeSnapshot(sessionId);
                        } catch (probeErr: unknown) {
                            // TLA+: docs/formal/session-orchestration/SnapshotStore.tla SweepDecide, FailClosedSweep
                            this.evictionProbeSkips += 1;
                            emitSessionManagerTrace(
                                sessionId,
                                `eviction skipped: snapshot probe failed (${normalizeError(probeErr).message}); keeping local cache`,
                                { level: "warn" },
                            );
                            return;
                        }
                        // Drain may have started while the probe was in flight (review TH-10).
                        if (this._drainKeepsCut(sessionId)) return;
                    }
                    const existing = this.sessions.get(sessionId);
                    if (existing?.getWorkspaceState().workspace || this.workspaceHeld.has(sessionId)) {
                        // Session workspaces: the eviction clock is the backstop
                        // for a release that never ran (section 4.5).
                        await this.releaseWorkspace(sessionId, { reason: "eviction", workerNodeId: this.workspaceWorkerNodeId ?? os.hostname(), lockHeld: true });
                    } else if (existing) {
                        await this._cancelAndDisconnect(sessionId, existing, "an eviction");
                        this._forgetWarmSession(sessionId);
                    }
                    if (!dirExists) {
                        this.sessionLastTouchedAt.delete(sessionId);
                        this._forgetTurnState(sessionId);
                        this.clearTurnCut(sessionId);
                        reclaimed++;
                        return;
                    }
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
                    if (committedMarker) {
                        // Committed snapshot in the store — pure local delete.
                        // TLA+: docs/formal/session-orchestration/SnapshotStore.tla IdleSweepLocalDelete, DrainStart, SweepDeleteTear
                        await removeLocalSessionDir(this.sessionStateDir, sessionId);
                        emitSessionManagerTrace(sessionId, `evicted (committed at v${committedMarker.version}); local cache reclaimed`);
                    } else if (this.sessionStore) {
                        // Unmarked dir. If the store already holds a VERSIONED
                        // chain for this session, the local files are a stale
                        // cache at best — reclaim without writing (a legacy
                        // dehydrate would destroy the CAS metadata and could
                        // roll the session back).
                        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
                        if (publishBlocker) {
                            // Reviews MF-1/MF-2 (#382), M1 (#376): the dir holds a turn that never committed (a dirty turn
                            // sentinel, for example a cut first turn whose retry's probe failed) or a cut turn's attempt.
                            // It is not the only copy of anything: the store keeps the last commit (or nothing), so the
                            // dir is deleted locally without probing or uploading.
                            // TLA+: docs/formal/session-orchestration/SnapshotStore.tla IdleSweepLocalDelete, DrainStart, SweepDeleteTear
                            await removeLocalSessionDir(this.sessionStateDir, sessionId);
                            emitSessionManagerTrace(sessionId, "evicted a dirty uncommitted turn dir; the store keeps its last commit", { level: "warn" });
                        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
                        } else if (probedHead?.exists && !probedHead.legacy) {
                            // TLA+: docs/formal/session-orchestration/SnapshotStore.tla SweepDecide
                            await removeLocalSessionDir(this.sessionStateDir, sessionId);
                            emitSessionManagerTrace(sessionId, `evicted (store versioned at v${probedHead.version}); stale unmarked cache reclaimed`);
                        } else {
                            // Legacy session: its local files may be the only copy.
                            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep, SweepProbe, SweepUpload
                            // TLA+: docs/formal/session-orchestration/SnapshotStore.tla SweepDecide, LegacyProbe, LegacyStep, LegacyDelete
                            await this._dehydrateUnlocked(sessionId, "eviction");
                            emitSessionManagerTrace(sessionId, "evicted via legacy dehydrate (no committed marker)");
                        }
                    } else {
                        return; // no store — leave local state alone
                    }
                    this.sessionLastTouchedAt.delete(sessionId);
                    this.sessionClientKeys.delete(sessionId);
                    this.sessionSdkVersions.delete(sessionId);
                    this.sessionModelRoutings.delete(sessionId);
                    this._forgetTurnState(sessionId);
                    this.clearTurnCut(sessionId);
                    reclaimed++;
                });
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                console.warn(`[SessionManager] eviction sweep skipped ${sessionId}: ${message}`);
            }
        };
        const queue = [...candidates];
        await Promise.all(Array.from({ length: Math.min(EVICTION_SWEEP_CONCURRENCY, queue.length) }, async () => {
            for (let sessionId = queue.shift(); sessionId !== undefined; sessionId = queue.shift()) await sweepOne(sessionId);
        }));

        // Reap crash-orphaned hydrate temp roots (finally blocks don't run
        // on SIGKILL) and session folders that a delete moved away but did not
        // finish deleting. They are dot-prefixed and never legitimate sessions.
        // Issue 317: an old temp root may still belong to a running hydrate (in
        // this process or in another one that shares the folder). The root is
        // taken by one rename before it is deleted (discardLocalDir), never
        // deleted in place. The hydrate installs its root by one rename of the
        // same entry (swapInSessionDir), so exactly one of the two succeeds: a
        // root that this reaper took is never put in place.
        // TLA+: docs/formal/session-orchestration/SnapshotStore.tla ReapRoot
        try {
            for (const entry of fs.readdirSync(this.sessionStateDir, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;
                if (!entry.name.startsWith(".ps-hydrate-") && !entry.name.startsWith(".ps-evict-")) continue;
                const orphan = path.join(this.sessionStateDir, entry.name);
                try {
                    if (now - fs.statSync(orphan).mtimeMs > 3_600_000) {
                        await discardLocalDir(orphan);
                    }
                } catch {}
            }
        } catch {}
        return reclaimed;
    }

    /**
     * Stop-turn interrupt primitive: abort the warm session's in-flight turn.
     *
     * LOCK-BYPASSING BY DESIGN — never take _withSessionLock here. runTurn
     * holds the session lock for the entire turn, so a lock-taking stop would
     * run only after the turn ended (defeating mid-flight stop). This method
     * only reads the warm map and touches ManagedSession in-memory state; the
     * runTurn activity remains the single writer of turn results.
     *
     * Sequence: set the stop marker (so the unwind classifies as "stopped"),
     * send the SDK abort, wait bounded time for the turn to unwind, and if the
     * SDK never fires session.idle escalate with forceSettleTurn() + warm
     * session invalidation (stop-turn plan, edge E3).
     */
    async abortWarmSessionTurn(
        sessionId: string,
        opts: { reason: string; expectedTurnIndex?: number; unwindGraceMs?: number; cancelTurnTasks?: boolean },
    ): Promise<AbortTurnResult> {
        const managed = this.sessions.get(sessionId);
        if (!managed) {
            return { outcome: "no_active_turn", detail: "no warm session on this worker" };
        }
        const active = managed.getActiveTurn();
        if (!active) {
            return { outcome: "no_active_turn", detail: "warm session has no turn in flight" };
        }
        if (
            opts.expectedTurnIndex != null
            && active.turnIndex >= 0
            && active.turnIndex !== opts.expectedTurnIndex
        ) {
            return {
                outcome: "no_active_turn",
                turnIndex: active.turnIndex,
                detail: `active turn ${active.turnIndex} does not match expected ${opts.expectedTurnIndex}`,
            };
        }

        // Marker first, then abort — the unwind classification can never miss it.
        managed.requestStop(opts.reason);
        try {
            managed.abort();
        } catch (err: any) {
            // Abort RPC failure is non-fatal: the force-settle escalation below
            // still unwinds the turn.
            void err;
        }

        // Session turn control (V4 Stop): stop the background tasks this turn
        // started. A shell the CLI moved to the background keeps the turn open
        // (no session.idle) and survives the abort; tasks of earlier turns are
        // kept. Bounded and never throws: the grace wait below is the backstop.
        if (opts.cancelTurnTasks) {
            try {
                // From the stopped turn's start to the Stop: never a later turn's tasks.
                const cancelled = await cancelBackgroundTasksWithin(managed, "stop task cancel", STOP_TASK_CANCEL_DEADLINE_MS,
                    { rounds: 3, pauseMs: 100, startedWithin: { since: active.startedAt, until: Date.now() } });
                if (cancelled > 0) emitSessionManagerTrace(sessionId, `stop cancelled ${cancelled} background task(s) of turn ${active.turnIndex}`);
            } catch (error: unknown) {
                emitSessionManagerTrace(sessionId, `stop could not cancel the turn's background tasks: ${normalizeError(error).message}`, { level: "warn" });
            }
        }

        // Review R2-2 (issue I1): from here on, only this turn's own run on this handle is settled or dropped. The turn may
        // end during an await above or below, and the next turn may then run on the same warm handle (the session lock is
        // free once the stopped turn's activity ends); that next turn is never settled by force or invalidated by this Stop.
        const stillRunning = () => this.sessions.get(sessionId) === managed && managed.getActiveTurn() === active;
        const graceMs = opts.unwindGraceMs ?? 8_000;
        const deadline = Date.now() + graceMs;
        while (stillRunning() && Date.now() < deadline) {
            await sleep(200);
        }
        if (!stillRunning()) {
            return { outcome: "stopped", turnIndex: active.turnIndex };
        }

        // Escalation: the SDK never fired session.idle. Settle the turn promise
        // ourselves, then drop the warm session so the next turn recreates it.
        // The turn's own activity drops it before it releases the session lock
        // (the unsettled run); the invalidation below is the backstop, and
        // drops the handle only if no later run started on it.
        const run = managed.getRunGeneration();
        managed.forceSettleTurn(opts.reason);
        managed.markRunUnsettled();
        const settleDeadline = Date.now() + 2_000;
        while (managed.getActiveTurn() === active && Date.now() < settleDeadline) {
            await sleep(100);
        }
        // Review R3-3: bounded, so a disconnect the CLI never answers does not hold the session lock.
        void this.invalidateWarmSession(sessionId, { onlyRun: { session: managed, run }, destroyDeadlineMs: FORCED_STOP_DESTROY_DEADLINE_MS }).catch(() => {});
        // A stopped turn ends its commands in the sandbox itself. This one does not end.
        if (managed.getActiveTurn() === active) void managed.endSandboxCommandsOfTurn?.(active);
        return { outcome: "stop_forced", turnIndex: active.turnIndex };
    }

    /**
     * Get existing session or create/resume one.
     * Merges: worker defaults → serializable config (from client) → in-memory config (tools/hooks).
     */
    async getOrCreate(
        sessionId: string,
        serializableConfig: SerializableSessionConfig,
        options?: { turnIndex?: number; trace?: SessionTraceWriter; lockHeld?: boolean; transcriptEpoch?: number; epochStart?: boolean; workflowTools?: WorkflowToolBinding;
            workflowAgentTools?: WorkflowAgentToolContext },
    ): Promise<ManagedSession> {
        const open = async () => {
            // Leases on the client being opened, released once it is warm (or the open failed).
            const leases: Array<() => void> = [];
            try {
                return await this._getOrCreateUnlocked(sessionId, serializableConfig, options, leases);
            } catch (error) {
                const homeAway = homeAwayOf(error);
                if (homeAway && !(serializableConfig as ManagedSessionConfig).workspaceHomeAway) {
                    // Only the sandbox cannot get the optional home. The session runs without folders, as when this Worker cannot get it.
                    delete (serializableConfig as ManagedSessionConfig).workspaceAttach;
                    (serializableConfig as ManagedSessionConfig).workspaceHomeAway = homeAway;
                    return await this._getOrCreateUnlocked(sessionId, serializableConfig, options, leases);
                }
                if (!this.sessions.has(sessionId)) this._forgetWarmSession(sessionId);
                throw error;
            } finally {
                for (const release of leases) release();
            }
        };
        if (!options?.lockHeld) {
            return this._withSessionLock(
                sessionId,
                "getOrCreate",
                open,
                { trace: options?.trace },
            );
        }
        return open();
    }

    /**
     * Identity sessions: the immutable identity mode of a session (cached), or
     * null with no catalog, no row or an unknown mode. A failed lookup throws, so
     * the turn fails closed. A catalog that cannot report identity is accepted
     * only while the sealed registry is { default } (every session is then
     * default); with an owner-bound identity registered it refuses the turn. Only an
     * authoritative answer is remembered (the catalog's own "default" or
     * "user", a catalog without the identity schema, or the sealed registry's
     * answer for a catalog without a lookup): an unknown, missing or unreadable
     * mode is never cached, so a later turn asks again and sees the row then.
     */
    private async _identityModeOf(sessionId: string): Promise<SessionIdentityMode | null> {
        const cached = this.sessionIdentityModes.get(sessionId);
        if (cached) return cached;
        if (!this.sessionCatalog) return null;
        if (typeof this.sessionCatalog.identitySchemaAvailable === "function"
            && !this.sessionCatalog.identitySchemaAvailable()) {
            this.sessionIdentityModes.set(sessionId, DEFAULT_IDENTITY_MODE);
            return DEFAULT_IDENTITY_MODE;
        }
        if (typeof this.sessionCatalog.getSessionIdentity !== "function") {
            if (!runAsMeRegistered()) {
                this.sessionIdentityModes.set(sessionId, DEFAULT_IDENTITY_MODE);
                return DEFAULT_IDENTITY_MODE;
            }
            throw new IdentitySessionError(
                `Session ${sessionId}: the session catalog cannot report identity sessions, so the turn is refused.`,
                IDENTITY_TRANSPORT_INCOMPATIBLE, 503);
        }
        const identity = await this.sessionCatalog.getSessionIdentity(sessionId);
        let stored: unknown;
        try { stored = (identity as { mode?: unknown } | null)?.mode; } catch { stored = undefined; }
        if (stored !== DEFAULT_IDENTITY_MODE && stored !== "user") return null;
        this.sessionIdentityModes.set(sessionId, stored);
        return stored;
    }

    /**
     * WO-TOOL-DECL: the trusted caller identity X of a session's tool calls, from its persisted identity (the catalog's
     * stored identity, resolved against the sealed registry), cached per session once resolved. With no catalog, no
     * identity schema or no identity lookup, or a row carrying no identity at all, X is the default identity only when
     * that is the only registered identity. Anything else that cannot be resolved is null: the call is refused.
     */
    /** The HTTP MCP gate, created on first use. */
    private _mcpGate(): McpHttpGateHost {
        if (!this.mcpHttpGate) {
            this.mcpHttpGate = createMcpHttpGate({
                callerIdentity: (sessionId) => this._mcpCallerIdentityId(sessionId),
                userSend: () => this.workerDefaults.mcpUserSend?.() ?? null,
            });
        }
        return this.mcpHttpGate;
    }

    /** The STDIO host registry, created on first use. */
    private _stdioHosts(): StdioHostRegistry {
        if (!this.stdioHosts) {
            this.stdioHosts = createStdioHostRegistry({
                callerIdentity: (sessionId) => this._mcpCallerIdentityId(sessionId),
                sessionOwner: (sessionId) => this.mcpSessionOwner(sessionId),
                renewRelayTicket: (request) => this.workerDefaults.identityMcpRelay?.()?.renewTicket?.(request) ?? null,
            });
        }
        return this.stdioHosts;
    }

    /**
     * A session's verified owner as the MCP host and the identity relay bind and compare it ("provider\u0001subject"),
     * or null when the session has none (or no catalog).
     */
    async mcpSessionOwner(sessionId: string): Promise<string | null> {
        if (!this.sessionCatalog) return null;
        const owner = (await this._readTurnLineage(sessionId)).owner;
        return owner ? `${owner.provider}\u0001${owner.subject}` : null;
    }

    /**
     * Audit and tests: what a server of a session's CLI configuration stands for: an HTTP gate endpoint's published
     * upstream URL, configured headers and credential target, or an unclaimed STDIO host ticket's launch definition.
     * null for anything else.
     */
    describeMcpLaunch(cfg: { url?: unknown; env?: Record<string, unknown> } | null | undefined): Record<string, unknown> | null {
        if (typeof cfg?.url === "string") {
            const described = this.mcpHttpGate?.describe(cfg.url);
            return described ? { ...described.binding, type: "http", canonicalId: described.canonicalId } : null;
        }
        const ticket = cfg?.env?.[STDIO_HOST_TICKET_ENV];
        const described = typeof ticket === "string" ? this.stdioHosts?.describe(ticket) : null;
        return described?.binding ? { ...described.binding, canonicalId: described.canonicalId } : null;
    }

    /** The STDIO hosts this manager owns (audit and tests). */
    mcpStdioHosts(): StdioHostInfo[] {
        return this.stdioHosts?.hosts() ?? [];
    }

    /**
     * End a session's MCP dispatch: its gate endpoints stop answering at once, its STDIO hosts are fenced (stale tickets,
     * no new claim) and then terminated and reaped exactly once. Other sessions are untouched.
     */
    private _closeMcpDispatch(sessionId: string): Promise<void> {
        this.mcpHttpGate?.closeSession(sessionId);
        if (!this.stdioHosts) return Promise.resolve();
        const hosts = this.stdioHosts;
        const previous = this.mcpHostTeardowns.get(sessionId) ?? Promise.resolve();
        const teardown = previous.then(() => hosts.closeSession(sessionId)).catch((error) => {
            console.warn(`[SessionManager] STDIO host teardown for ${sessionId} failed: ${normalizeError(error).message}`);
        }).finally(() => { if (this.mcpHostTeardowns.get(sessionId) === teardown) this.mcpHostTeardowns.delete(sessionId); });
        this.mcpHostTeardowns.set(sessionId, teardown);
        return teardown;
    }

    /**
     * The CLI's copy of a session's MCP servers, right before a create or resume: every HTTP server becomes a local
     * endpoint of the dispatch gate bound to its published binding (the CLI holds no upstream URL and no header); every
     * STDIO server becomes the launcher shim with a single-use ticket for the session's worker-owned host. A server
     * without a trusted canonical id, a published binding, or a transport a gate can front (legacy SSE), is dropped
     * (fail closed).
     */
    private async _dispatchMcpServers(sessionId: string, servers: Record<string, any>,
        canonicalOf: (server: string) => string | null,
        periodOf: (canonicalId: string) => number = (id) => mcpPackageServicePeriod(id)): Promise<Record<string, any>> {
        const pending = this.mcpHostTeardowns.get(sessionId);
        if (pending) await pending;
        const out: Record<string, any> = {};
        for (const [name, cfg] of Object.entries(servers)) {
            if (!cfg || typeof cfg !== "object") continue;
            const remote = cfg.type === "http" || cfg.type === "sse" || (typeof cfg.url === "string" && typeof cfg.command !== "string");
            const tools = Array.isArray(cfg.tools) ? { tools: [...cfg.tools] } : {};
            const timeout = typeof cfg.timeout === "number" ? { timeout: cfg.timeout } : {};
            if (!remote) {
                const canonicalId = canonicalOf(name);
                if (!canonicalId || typeof cfg.command !== "string") {
                    console.warn(`[SessionManager] MCP server "${name}" has no trusted binding; not offered.`);
                    continue;
                }
                const relayEnv: Record<string, string> = {};
                const definitionEnv: Record<string, unknown> = { ...(cfg.env && typeof cfg.env === "object" ? cfg.env : {}) };
                for (const key of ["PILOTSWARM_IDENTITY_RELAY_SOCKET", "PILOTSWARM_IDENTITY_RELAY_TICKET"]) {
                    if (typeof definitionEnv[key] === "string") relayEnv[key] = definitionEnv[key] as string;
                    delete definitionEnv[key];
                }
                try {
                    const shim = this._stdioHosts().issue({ sessionId, server: name, canonicalId, relayEnv,
                        ...(canonicalId.startsWith("pkg:") ? { attached: mcpTransportBindingOf({ ...cfg, env: definitionEnv }), period: periodOf(canonicalId) } : {}) });
                    out[name] = { ...(cfg.type ? { type: cfg.type } : {}), command: shim.command, args: shim.args, env: shim.env, ...tools, ...timeout };
                } catch (error) {
                    console.warn(`[SessionManager] MCP server "${name}" not offered: ${normalizeError(error).message}`);
                }
                continue;
            }
            const canonicalId = canonicalOf(name);
            if (!canonicalId || cfg.type !== "http") {
                console.warn(`[SessionManager] MCP server "${name}" ${canonicalId ? "uses a transport the dispatch gate cannot front" : "has no trusted binding"}; not offered.`);
                continue;
            }
            try {
                const { url } = await this._mcpGate().open({ sessionId, server: name, canonicalId,
                    ...(canonicalId.startsWith("pkg:") ? { attached: mcpTransportBindingOf(cfg), period: periodOf(canonicalId) } : {}) });
                out[name] = { type: "http", url, ...tools, ...timeout };
            } catch (error) {
                console.warn(`[SessionManager] MCP server "${name}" not offered: ${normalizeError(error).message}`);
            }
        }
        return out;
    }

    /** The trusted caller identity of a session's tool calls (_toolCallerIdentityId). */
    toolCallerIdentityId(sessionId: string): Promise<string | null> {
        return this._toolCallerIdentityId(sessionId);
    }

    /** The exact identity of a session's MCP calls (_mcpCallerIdentityId), for the identity MCP relay's per-request check. */
    mcpCallerIdentityId(sessionId: string): Promise<string | null> {
        return this._mcpCallerIdentityId(sessionId);
    }

    /**
     * ASME-DELEAK 3b: the exact registered identity of a session's MCP calls, for MCP discovery and every MCP call (HTTP
     * gate, STDIO host, relay): its stored name bound under its stored provider pin (boundSessionIdentity: bindingOf), never its mode. A row
     * carrying no name and no pin (or no catalog) is the default identity only when that is the only registered identity
     * (defaultOnlyCallerIdentity). Anything else, an unknown name or a pin that is not the identity's own built-in key
     * included, is null: no MCP server is offered and every call is refused.
     */
    private async _mcpCallerIdentityId(sessionId: string): Promise<string | null> {
        const cached = this.mcpCallerIdentities.get(sessionId);
        if (cached) return cached;
        const catalog = this.sessionCatalog;
        let id: string | null;
        try {
            if (!catalog || (typeof catalog.identitySchemaAvailable === "function" && catalog.identitySchemaAvailable() === false)
                || typeof catalog.getSessionIdentity !== "function") {
                id = defaultOnlyCallerIdentity();
            } else {
                const stored = await catalog.getSessionIdentity(sessionId);
                const name = stored?.identity;
                const pin = stored?.binding;
                if ((name === undefined || name === null || name === "") && (pin === undefined || pin === null)) id = defaultOnlyCallerIdentity();
                else id = boundSessionIdentity(stored)?.id ?? null;
            }
        } catch {
            return null;
        }
        if (id) this.mcpCallerIdentities.set(sessionId, id);
        return id;
    }

    private async _toolCallerIdentityId(sessionId: string): Promise<string | null> {
        const cached = this.toolCallerIdentities.get(sessionId);
        if (cached) return cached;
        const catalog = this.sessionCatalog;
        let id: string | null;
        try {
            if (!catalog || (typeof catalog.identitySchemaAvailable === "function" && catalog.identitySchemaAvailable() === false)
                || typeof catalog.getSessionIdentity !== "function") {
                id = defaultOnlyCallerIdentity();
            } else {
                const stored = await catalog.getSessionIdentity(sessionId);
                let name: unknown; let mode: unknown;
                try { name = (stored as { identity?: unknown } | null)?.identity; mode = (stored as { mode?: unknown } | null)?.mode; }
                catch { return null; }
                if ((name === undefined || name === null || name === "") && (mode === undefined || mode === null)) id = defaultOnlyCallerIdentity();
                else id = resolveSessionIdentityId(typeof name === "string" ? name : null, typeof mode === "string" ? mode : null,
                    storedIdentityBinding(stored));
            }
        } catch {
            return null;
        }
        if (id) this.toolCallerIdentities.set(sessionId, id);
        return id;
    }

    /**
     * Requirement 16: list_logical_identities for a session, from its persisted state only. The owner is the tree's
     * owner (the lineage walk that admission uses); for an owner-bound identity it must be the identity's own principal.
     * The current identity is the session's stored binding, read again here and equal to the trusted tool caller. No
     * viewer, triggering user, invocation field or executor is read. Every failure is a fixed refusal, never default.
     */
    /**
     * Requirement 16, option A: the owner's picker context of the session's tree, as its root stored it at create
     * (migration 0127). Never a viewer's, a sender's or this call's. null (a legacy root, an unreadable row): the catalog
     * refuses LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE.
     */
    private async _logicalIdentityPickerContext(sessionId: string): Promise<LogicalIdentityPickerContext | null> {
        const catalog = this.sessionCatalog;
        if (!catalog || typeof catalog.getTreeBindContext !== "function") return null;
        try { return await catalog.getTreeBindContext(sessionId); } catch { return null; }
    }

    private async _logicalIdentityCatalog(sessionId: string): Promise<LogicalIdentityCatalog> {
        const catalog = this.sessionCatalog;
        if (!catalog || typeof catalog.getSessionIdentity !== "function") throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_OWNER_UNKNOWN);
        let row: any; let owner: UserPrincipal | null;
        try { ({ row, owner } = await this._readTurnLineage(sessionId)); }
        catch { throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_OWNER_UNKNOWN); }
        if (!row || row.isSystem || !owner || (owner.provider === SYSTEM_USER_PRINCIPAL.provider && owner.subject === SYSTEM_USER_PRINCIPAL.subject)) {
            throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_OWNER_UNKNOWN);
        }
        let stored: any;
        try { stored = await catalog.getSessionIdentity(sessionId); }
        catch { throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_BINDING_UNRESOLVED); }
        const name = typeof stored?.identity === "string" && stored.identity !== "" ? stored.identity : null;
        const mode = typeof stored?.mode === "string" ? stored.mode : null;
        const current = stored && (name || mode) ? resolveSessionIdentityId(name, mode, storedIdentityBinding(stored)) : null;
        const caller = await this._toolCallerIdentityId(sessionId).catch(() => null);
        if (!current || current !== caller) throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_BINDING_UNRESOLVED);
        let bound: ReturnType<ReturnType<typeof identityRegistry>["get"]>;
        try { bound = identityRegistry().get(current); } catch { bound = null; }
        if (!bound) throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_BINDING_UNRESOLVED);
        if ((bound.ownerBound || bound.providerKind === "owner-token-broker")
            && (stored.provider !== owner.provider || stored.subject !== owner.subject)) {
            throw new LogicalIdentityCatalogError(LOGICAL_IDENTITY_BINDING_UNRESOLVED);
        }
        return listLogicalIdentities({ owner, currentIdentityId: current, pickerContext: await this._logicalIdentityPickerContext(sessionId) });
    }

    /**
     * Whether a failed disconnect may resume the session with the stock worker tools and approval handler. This needs
     * positive evidence of a default session: the catalog's stored identity for this session says "default", or the
     * catalog reports it has no identity schema (so it holds no owner-bound session). A worker with no catalog and a
     * { default } registry keeps the retry, as before. A restricted config, an owner-bound or unknown row, a catalog that
     * cannot report identity, or a failed lookup is never resumed that way; an inferred or cached "default" is not
     * evidence (TEARDOWN-01).
     */
    private async _teardownResumeAllowed(sessionId: string): Promise<boolean> {
        const warmConfig = this.sessionConfigs.get(sessionId);
        // 3a-2: an owner-bound session takes the retry only when its bound identity declares teardownResume (frozen at seal).
        const identityResume = warmConfig?.identityRestricted === true && warmConfig.identitySessionPolicy?.teardownResume === true;
        if (warmConfig?.identityRestricted === true && !identityResume) return false;
        if (warmConfig && warmConfig.identitySessionPolicy?.teardownResume === false) return false;
        const catalog = this.sessionCatalog;
        if (!catalog) return !runAsMeRegistered();
        try {
            if (typeof catalog.identitySchemaAvailable === "function" && catalog.identitySchemaAvailable() === false) return true;
            if (typeof catalog.getSessionIdentity !== "function") return false;
            const identity = await catalog.getSessionIdentity(sessionId);
            // The mode on its own, in try/catch: a getter that throws is unknown, never a default session.
            let mode: unknown;
            try { mode = (identity as { mode?: unknown } | null)?.mode; } catch { return false; }
            return mode === DEFAULT_IDENTITY_MODE || (identityResume && mode === "user");
        } catch {
            return false;
        }
    }

    /**
     * A default-mode session's stored identity id, resolved against the sealed registry before any turn. It rejects
     * removed or mode-incompatible identity ids: the named id must still be registered, and its registered mode must be
     * the stored mode. It also rejects a provider change that keeps the mode: the registered provider must be the one
     * the tree was pinned to at root creation (requirement 2). A failed lookup refuses too. A catalog without the
     * identity schema or lookup, no row, or a legacy row without a name keeps today's behaviour.
     */
    private async _assertStoredIdentityRegistered(sessionId: string): Promise<void> {
        const catalog = this.sessionCatalog;
        if (!catalog || typeof catalog.getSessionIdentity !== "function") return;
        const refuse = () => new IdentitySessionError(
            `Session ${sessionId}: its identity is no longer registered as it was; the turn is refused.`, IDENTITY_LOOKUP_UNAVAILABLE, 503);
        let name: unknown;
        let binding: string | null | undefined;
        try {
            if (typeof catalog.identitySchemaAvailable === "function" && catalog.identitySchemaAvailable() === false) return;
            const stored = await catalog.getSessionIdentity(sessionId);
            if (!stored) return;
            name = (stored as { identity?: unknown }).identity;
            binding = storedIdentityBinding(stored);
        } catch {
            throw refuse();
        }
        // A row without a name (a legacy sentinel or none) or without its pin resolves to nothing: refused, never default.
        if (typeof name !== "string" || resolveSessionIdentityId(name, null, binding) === null) {
            throw refuse();
        }
    }

    /**
     * Identity sessions: with no owner-bound identity in the sealed registry, an
     * existing identity session does not run. Nor does it run when the
     * platform uses managed identity (Entra) database auth (env, or as the
     * catalog reports it).
     * Returns true for an identity session (which then runs only the identity
     * tool allowlist).
     */
    /**
     * 3a-2: the frozen `policy.session` of a session's bound identity (sealed registry). A restricted (owner-bound identities) session
     * whose identity cannot be read again gets today's restrictions (fail closed); any other session gets the regular
     * session unless its bound identity declares a block. Read only when some registration declares one.
     */
    private async _sessionIdentityPolicy(sessionId: string, identityRestricted: boolean): Promise<IdentitySessionPolicy> {
        const fallback: IdentitySessionPolicy = identityRestricted ? LEGACY_RESTRICTED_SESSION_POLICY : REGULAR_SESSION_POLICY;
        let registry: ReturnType<typeof identityRegistry>;
        try { registry = identityRegistry(); } catch { return fallback; }
        if (!identityRestricted && !registry.ids().some((id) => registry.get(id)?.sessionContract === "declared")) return fallback;
        const catalog = this.sessionCatalog;
        if (!catalog || typeof catalog.getSessionIdentity !== "function") return identityRestricted ? fallback : registry.defaultIdentity().session ?? fallback;
        try {
            const stored = await catalog.getSessionIdentity(sessionId);
            const logical = stored ? resolveSessionIdentityId(stored.identity ?? null, stored.mode, storedIdentityBinding(stored)) : null;
            return (logical ? registry.get(logical)?.session : null) ?? fallback;
        } catch {
            return fallback;
        }
    }

    private async _identityRestrictedSession(sessionId: string): Promise<boolean> {
        const mode = await this._identityModeOf(sessionId);
        if (mode === DEFAULT_IDENTITY_MODE) {
            await this._assertStoredIdentityRegistered(sessionId);
            return false;
        }
        if (!this.sessionCatalog && mode === null) return false;
        if (mode !== "user") {
            throw new IdentitySessionError("The session identity could not be established.", IDENTITY_LOOKUP_UNAVAILABLE, 503);
        }
        // The logical identity, revalidated before any turn: it must resolve now to a registered owner-bound identity on
        // the owner-token broker. It rejects removed or mode-incompatible identity ids; it never runs as another.
        const stored = await this.sessionCatalog?.getSessionIdentity?.(sessionId).catch(() => null);
        const logical = stored ? resolveSessionIdentityId(stored.identity ?? null, stored.mode, storedIdentityBinding(stored)) : null;
        const registered = logical ? identityRegistry().get(logical) : null;
        if (!registered || !registered.ownerBound || registered.providerKind !== "owner-token-broker") {
            throw new IdentitySessionError(`Session ${sessionId}: its identity is no longer registered as it was; the turn is refused.`,
                IDENTITY_LOOKUP_UNAVAILABLE, 503);
        }
        const disabled = identitySessionsDisabledReason(process.env, { catalog: this.sessionCatalog });
        if (disabled) {
            throw new IdentitySessionError(
                `Session ${sessionId} is an identity session and ${disabled}.`,
                IDENTITY_SESSIONS_DISABLED, 403);
        }
        return true;
    }

    /**
     * Identity sessions: whether a Workflow agent step runs as owner-bound identities. Fail closed: the step's own identity and its
     * Workflow session's identity must both be known ("default" or "user"); a lookup that fails, returns nothing or an
     * unknown mode refuses the step (IDENTITY_LOOKUP_UNAVAILABLE), and either one being "user" makes it owner-bound identities. A step
     * whose Workflow runs as the user but which is itself recorded as managed is refused: it never runs as the deployment itself.
     */
    private async _workflowStepIdentityRestricted(sessionId: string, workflowSessionId: string): Promise<boolean> {
        const refuse = (why: string) => new IdentitySessionError(
            `Workflow step ${sessionId}: ${why}, so it does not run (it never runs with the deployment's own credentials). Nothing was run.`,
            IDENTITY_LOOKUP_UNAVAILABLE, 503);
        const modeOf = async (id: string) => {
            let mode: unknown;
            try { mode = await this._identityModeOf(id); }
            catch (error) {
                if (error instanceof IdentitySessionError) throw error;
                throw refuse("its identity could not be looked up");
            }
            if (mode !== DEFAULT_IDENTITY_MODE && mode !== "user") throw refuse(`the identity of session ${id} is unknown`);
            return mode;
        };
        const [stepMode, workflowMode] = await Promise.all([modeOf(sessionId), modeOf(workflowSessionId)]);
        if (stepMode === DEFAULT_IDENTITY_MODE && workflowMode === "user") throw refuse("its Workflow is owner-bound but the step is not marked owner-bound");
        if (stepMode !== "user" && workflowMode !== "user") {
            // Default-mode step and Workflow: each stored identity id must still resolve, as at any other turn start.
            await this._assertStoredIdentityRegistered(sessionId);
            await this._assertStoredIdentityRegistered(workflowSessionId);
            return false;
        }
        await this._identityRestrictedSession(stepMode === "user" ? sessionId : workflowSessionId);
        return true;
    }

    /**
     * A session's own catalog row and the owner its lineage resolves to (resolveEffectiveSpawnOwner). A session with a
     * parent id is never a root: its own row that cannot be read refuses (IDENTITY_LOOKUP_UNAVAILABLE), a parent that
     * cannot be read refuses (IDENTITY_PARENT_UNAVAILABLE), and a parent that is not there refuses (PARENT_DELETED).
     * A parent read that does not answer in time is a transient failure. Only a transient read failure is retryable.
     * A system session is held to the same rule; only a row with no parent id is a root. An own row that is not there
     * gives null (turn start refuses it on its identity).
     */
    /** How long turn start waits for a session's parent read before it refuses (IDENTITY_PARENT_UNAVAILABLE). */
    parentReadTimeoutMs = PARENT_READ_TIMEOUT_MS;

    private async _readTurnLineage(sessionId: string, knownRow?: any): Promise<{ row: any; owner: UserPrincipal | null }> {
        const reads = new Map<string, Promise<any>>();
        const read = (id: string): Promise<any> => {
            let pending = reads.get(id);
            if (!pending) reads.set(id, pending = this.sessionCatalog!.getSession(id));
            return pending;
        };
        let row: any;
        try {
            row = knownRow ?? await read(sessionId);
        } catch (error) {
            throw identityLineageLookupRefusal(sessionId, error);
        }
        if (!row) return { row: null, owner: null };
        const parentSessionId = typeof row.parentSessionId === "string" && row.parentSessionId ? row.parentSessionId : null;
        if (parentSessionId) {
            let parent: any;
            try {
                parent = await parentReadWithin(read(parentSessionId), this.parentReadTimeoutMs);
            } catch (error) {
                throw identityParentUnavailable(sessionId, parentSessionId, isTransientCmsError(error));
            }
            if (!parent) throw identityParentMissing(sessionId, parentSessionId);
        }
        const owner = await resolveEffectiveSpawnOwner(id => id === sessionId ? Promise.resolve(row) : read(id), sessionId);
        return { row, owner };
    }

    private async _getOrCreateUnlocked(
        sessionId: string,
        serializableConfig: SerializableSessionConfig,
        options?: { turnIndex?: number; trace?: SessionTraceWriter; lockHeld?: boolean; transcriptEpoch?: number; epochStart?: boolean; workflowTools?: WorkflowToolBinding;
            workflowAgentTools?: WorkflowAgentToolContext },
        leases?: Array<() => void>,
    ): Promise<ManagedSession> {
        this.sessionLastTouchedAt.set(sessionId, Date.now());
        // No catalog and no cached mode: no identity row can exist, and skipping
        // the await keeps resume ordering as it was before identity sessions.
        const identityRestricted = this.sessionCatalog || this.sessionIdentityModes.has(sessionId)
            ? options?.workflowAgentTools && this.sessionCatalog
                ? await this._workflowStepIdentityRestricted(sessionId, options.workflowAgentTools.workflowSessionId)
                : await this._identityRestrictedSession(sessionId)
            : false;
        // What the session's bound identity declares it may use (policy.features); an identity that does not resolve gets
        // nothing. Only a restricted (owner-bound identities) tree is gated by it.
        const identityFeatures = identityRestricted ? await catalogSessionFeatures(this.sessionCatalog as any, sessionId) : RESTRICTIVE_IDENTITY_FEATURES;
        // An owner-bound tree runs its own Workflows when its identity declares them, the catalog reports identities (each
        // Workflow tool checks the tree) and it keeps a Workflow store. Its agent steps inherit owner-bound identities; its script steps
        // run sandboxed with no credentials.
        const identityTreeWorkflows = identityRestricted && identityFeatures.workflows && typeof (this.sessionCatalog as any)?.getSessionIdentity === "function"
            && typeof (this.sessionCatalog as any)?.workflowStore === "function";
        // 3a-2: the bound identity's frozen policy.session decides each session key below (BC16); never the provider kind.
        const identitySession = await this._sessionIdentityPolicy(sessionId, identityRestricted);
        const storedBinding = readWorkflowToolBinding(serializableConfig.toolGrant);
        const bindingRestricted = !identitySession.workflowBinding;
        // An ordinary spawn in an identity tree carries no Workflow binding (captureSpawnTools). A child created before
        // that carries the spawn binding; it is dropped, and the child's tools follow the identity allowlist.
        const droppedSpawnBinding = bindingRestricted && storedBinding?.agentStepStateId === "spawn"
            && !options?.workflowTools && !options?.workflowAgentTools;
        // An owner-bound tree's own agent step runs (identityTreeWorkflows); a script tool session or any other binding does not.
        const identityAgentStep = identityTreeWorkflows && Boolean(options?.workflowAgentTools) && !options?.workflowTools
            && storedBinding?.agentStepStateId !== "spawn";
        if (bindingRestricted && !droppedSpawnBinding && !identityAgentStep
            && (options?.workflowTools || options?.workflowAgentTools || storedBinding)) {
            throw new IdentitySessionError(!identityRestricted
                ? `Session ${sessionId}: its identity does not allow a Workflow binding. Nothing was run.`
                : identityTreeWorkflows
                ? `Session ${sessionId} is an owner-bound session; a Workflow script cannot open a tool session in an owner-bound session. Scripts run only in the sandbox. Nothing was run.`
                : `Session ${sessionId} is an owner-bound session; a Workflow cannot run in an owner-bound session. Nothing was run.`);
        }
        // Read before any package definition: one whose package leaves while this session is composed is not opened.
        const mcpServicePeriods = captureMcpServicePeriods();
        const mcpPeriodOf = (canonicalId: string) => mcpPackageServicePeriod(canonicalId, mcpServicePeriods);
        let agentBinding: WorkflowToolBinding | null = null;
        let agentBindingRefusal: string | null = null;
        const earlierVisit = this.workflowParentAgentTools.get(sessionId);
        const newVisit = options?.workflowAgentTools && earlierVisit && earlierVisit.nodeExecutionId !== options.workflowAgentTools.nodeExecutionId;
        if (newVisit) this.workflowBindingRecords.delete(sessionId);
        const spawnBinding = droppedSpawnBinding ? null : storedBinding;
        let admissionRow: Awaited<ReturnType<SessionCatalog["getSession"]>> | undefined;
        if (options?.workflowAgentTools) {
            try {
                agentBinding = await this.readWorkflowAgentBinding(sessionId, options.workflowAgentTools,
                    row => { admissionRow = row; });
            } catch (error) {
                if (!(error instanceof WorkflowToolAuthorityError)) throw error;
                agentBindingRefusal = error.message;
            }
        }
        if (spawnBinding && !agentBinding) agentBinding = spawnBinding;
        const workflowBinding = options?.workflowTools ?? agentBinding;
        const workflowSessionId = options?.workflowAgentTools?.workflowSessionId ?? sessionId;
        if (spawnBinding && !options?.workflowAgentTools) {
            if (!this.workflowBindingRecords.has(sessionId)) {
                const [row] = await Promise.all([
                    this.sessionCatalog?.getSession(sessionId),
                    this.readWorkflowBindingRecord(sessionId, sessionId),
                ]);
                if (!row) throw new WorkflowToolAuthorityError("Workflow parent authority is no longer available.");
                admissionRow = row;
                await this.checkSpawnBindingRow(sessionId, row, spawnBinding);
            }
            this.checkRecordedWorkflowBinding(await this.readWorkflowBindingRecord(sessionId, sessionId), spawnBinding, true);
        }
        let workflowSnapshot = workflowBinding
            ? agentBinding
                ? await this.cachedWorkflowSnapshot(sessionId, workflowBinding,
                    await this.readWorkflowBindingRecord(sessionId, workflowSessionId), true)
                : await this.authorizeWorkflowTools(workflowSessionId, workflowBinding, undefined, true, false, sessionId,
                    row => { admissionRow = row; })
            : null;
        // A lineage read that fails is not "no parent" (its own row, or a parent on the owner walk): the turn is refused
        // here, before any warm reuse, workspace release, token, client or event. A missing row keeps today's path.
        const lineage = this.sessionCatalog ? await this._readTurnLineage(sessionId, admissionRow) : null;
        const bindingRecord = this.workflowBindingRecords.get(sessionId);
        const snapshotRecord = this.workflowSnapshots.get(sessionId);
        if ((options?.workflowTools || spawnBinding) && workflowSnapshot) {
            const id = serializableConfig.boundAgentPackageId;
            const pin = workflowSnapshot.pins.find(candidate => candidate.packageId === id);
            if (pin?.reason) {
                const { boundAgentName, boundAgentPackageId, boundAgentSource, ...rest } = serializableConfig;
                serializableConfig = { ...rest, detachedPackageToolPolicy: "reject",
                    toolNames: rest.toolNames?.filter(name => workflowSnapshot!.labels.toolSources[name] !== id) };
            } else if (pin) {
                serializableConfig = { ...serializableConfig, boundAgentPackageId: pinnedAgentPackageId(pin.packageId, pin.revision) };
            }
        }
        // Workflow package pins (R18): the exact earlier package
        // revision this session runs is installed here before its copy is resolved. One that cannot be served leaves the
        // binding unresolved, and the session fails as any unavailable bound package does.
        if (isPinnedAgentPackageId(serializableConfig.boundAgentPackageId)) {
            await this.workerDefaults.ensurePinnedAgentPackageRevision?.(serializableConfig.boundAgentPackageId!);
        }
        const turnIndex = options?.turnIndex;
        const trace = options?.trace;
        const transcriptEpoch = options?.transcriptEpoch ?? 0;
        const epochStart = options?.epochStart === true;
        const inheritedToolNames = Array.from(new Set([
            ...(this.workerDefaults.frameworkBaseToolNames ?? []),
            ...(this.workerDefaults.appDefaultToolNames ?? []),
            ...(serializableConfig.toolNames ?? []),
            // An identity session gets the owner-token tools this worker registered (deployment tools only).
            ...(identityRestricted ? identityOwnerTokenToolNames().filter(name => this.staticToolNames
                ? this.staticToolNames.has(name) : this.toolRegistry.has(name) && !this.packageToolNames.has(name)) : []),
        ]));
        let effectiveSerializableConfig: SerializableSessionConfig = inheritedToolNames.length > 0
            ? { ...serializableConfig, toolNames: inheritedToolNames }
            : serializableConfig;
        // Which copy of the bound agent does this session get? Owner-aware:
        // the session owner's own user-scope package copy shadows the shared
        // one, the same rule the registry resolver applies at create time.
        // Resolved once here; prompt, descriptor, MCP, and tool-handler picks
        // below all follow the same copy so a session can never mix copies.
        const sessionOwnerKey = effectiveSerializableConfig.boundAgentName
            ? await this._sessionAgentOwnerKey(sessionId)
            : null;
        // L2: after the worker let the session go, the in-process client's own config (tools, hooks) is the base again.
        let storedConfig = this.sessionConfigs.get(sessionId) ?? this.clientSessionConfigs.get(sessionId);
        if (spawnBinding?.inMemory?.policy) {
            const ancestor = spawnBinding.inMemory.ancestorSessionId;
            const inherited = this.clientSessionConfigs.get(ancestor);
            if (!hasRequiredInMemoryPolicy(spawnBinding.inMemory, inherited)) {
                await this.dropWarmSession(sessionId);
                throw new WorkflowToolAuthorityError(`Inherited in-memory policy from session '${ancestor}' is unavailable on this worker.`);
            }
            storedConfig = { ...storedConfig, ...this.inheritedPolicyReference(spawnBinding.inMemory) };
        }
        let boundAgentCopy: AgentCopyEntry | undefined;
        let resolvedTools: Tool<any>[];
        // SESSION-TOOL-BIND: this turn's view of the session's per-session tools, taken once; offers and calls check it.
        const sessionToolView = this._sessionToolView(sessionId);
        try {
            boundAgentCopy = resolveBoundAgentCopy(this.workerDefaults, effectiveSerializableConfig, sessionOwnerKey);
            // Snapshot the selected prompt and descriptor. A registry refresh in the
            // middle of a turn must not change instructions while handlers still
            // belong to the previously selected version.
            if (boundAgentCopy) boundAgentCopy = {
                ...boundAgentCopy,
                ...(boundAgentCopy.toolNames ? { toolNames: [...boundAgentCopy.toolNames] } : {}),
                ...(boundAgentCopy.workflows ? { workflows: [...boundAgentCopy.workflows] } : {}),
                ...(boundAgentCopy.nativeTaskTools ? { nativeTaskTools: structuredClone(boundAgentCopy.nativeTaskTools) } : {}),
                ...(boundAgentCopy.descriptor ? { descriptor: { ...boundAgentCopy.descriptor } } : {}),
            };
            if (boundAgentCopy?.toolNames && effectiveSerializableConfig.boundAgentName
                && (effectiveSerializableConfig.boundAgentPackageId || effectiveSerializableConfig.detachedPackageToolPolicy
                    || effectiveSerializableConfig.namedAgentToolAdditions !== undefined)) {
                // Named definitions refresh as a unit. Roots may add ordinary
                // application tools; protected children receive only defaults and
                // their definition. Legacy package roots have no provenance, so
                // retain their ordinary names but never stale package capabilities.
                const additions = effectiveSerializableConfig.detachedPackageToolPolicy
                    ? []
                    : (effectiveSerializableConfig.namedAgentToolAdditions ?? effectiveSerializableConfig.toolNames ?? [])
                        .filter(name => this.staticToolNames?.has(name) || !this.packageToolNames.has(name));
                effectiveSerializableConfig = {
                    ...effectiveSerializableConfig,
                    toolNames: [...new Set([
                        ...(this.workerDefaults.frameworkBaseToolNames ?? []),
                        ...(this.workerDefaults.appDefaultToolNames ?? []),
                        ...boundAgentCopy.toolNames,
                        ...additions,
                    ])],
                };
            }
            if (effectiveSerializableConfig.boundAgentSource === "deployment") {
                // A deployment definition is bound, but owns no registry package.
                // It cannot borrow a shared/private package's exported handlers.
                effectiveSerializableConfig = { ...effectiveSerializableConfig, detachedPackageToolPolicy: "reject" };
            }
            // A step's admitted tools arrive through its capability attachment, so they are not resolved twice. An owner-bound
            // session gets no attachment (below): it resolves them here, and the identity guard and allowlist decide them.
            const admittedCapabilities = agentBinding?.agentStepStateId && !identityRestricted
                ? new Set(agentBinding.tools.map(tool => tool.name)) : null;
            const resolveConfig = admittedCapabilities ? { ...effectiveSerializableConfig,
                toolNames: effectiveSerializableConfig.toolNames?.filter(name => !admittedCapabilities.has(name)) } : effectiveSerializableConfig;
            const ownTools = this.sessionApplicationTools.get(sessionId);
            // The package-tool refusals (PackageToolBindingError) apply to every supplied tool, also one whose name a session
            // tool may not take; the composed set then leaves such a tool out (SESSION-TOOL-BIND, _sessionToolNameTaken).
            this._resolveTools({ tools: ownTools }, resolveConfig, boundAgentCopy?.packageId);
            resolvedTools = this._resolveTools(
                { tools: ownTools?.filter(tool => !this._sessionToolNameTaken(tool)) }, resolveConfig, boundAgentCopy?.packageId);
            resolvedTools = this._markSessionTools(sessionId, resolvedTools, sessionToolView);
        } catch (error) {
            // Failed authorization/removal must not leave a reusable handle with
            // the previous package's handlers or MCP grants.
            await this.dropWarmSession(sessionId);
            this.sessionAgentCopies.delete(sessionId);
            throw error;
        }
        // Re-check at bind: the catalog or the tool classes may have changed since the portal or the spawn checked it,
        // and workers of mixed versions may serve one tree. Root, child or Workflow agent: one check, one refusal.
        if (effectiveSerializableConfig.boundAgentName) {
            const refusal = await this._agentIdentityRefusal(sessionId, identitySession, effectiveSerializableConfig.boundAgentName,
                boundAgentCopy?.packageId ?? effectiveSerializableConfig.boundAgentPackageId ?? null);
            if (refusal) {
                // An agent that may not run in this place is refused for that: no other identity would help.
                await this._checkRootOnlyPlacement(sessionId, boundAgentCopy, effectiveSerializableConfig, lineage?.row ?? null);
                await this.dropWarmSession(sessionId);
                this.sessionAgentCopies.delete(sessionId);
                throw refusal;
            }
        }
        // Capture MCP grants with the same registry snapshot, before asynchronous
        // provider/catalog work below can allow a package reload to intervene.
        const boundAgentMcpServers = !effectiveSerializableConfig.boundAgentName || !boundAgentCopy
            ? undefined
            : boundAgentCopy.packageId
                ? this.workerDefaults.agentMcpServers?.[packageAgentKey(boundAgentCopy.packageId, effectiveSerializableConfig.boundAgentName)]
                : this.workerDefaults.agentMcpServers?.[effectiveSerializableConfig.boundAgentName];
        // An agent with a tool ceiling gets only the MCP servers it declares: no base or default map, no attachment.
        const agentCeiling = Array.isArray(boundAgentCopy?.toolCeiling) ? [...boundAgentCopy!.toolCeiling] : null;
        const agentOwnMcpNames = new Set(Object.keys(boundAgentMcpServers ?? {}));
        const effectiveMcpServers = {
            ...(agentCeiling ? {} : this.workerDefaults.baseMcpServers ?? {}),
            ...(boundAgentMcpServers ?? {}),
        };

        const config: ManagedSessionConfig = {
            ...storedConfig,
            ...effectiveSerializableConfig,
            tools: resolvedTools.length > 0 ? resolvedTools : undefined,
            hooks: storedConfig?.hooks,
            turnTimeoutMs: this.workerDefaults.turnTimeoutMs,
            turnInactivityTimeoutMs: this.workerDefaults.turnInactivityTimeoutMs,
        };
        if ((effectiveSerializableConfig as ManagedSessionConfig).workflowAgentChild && boundAgentCopy?.initialRequiredTool) {
            config.workflowStartupRequiredTool = boundAgentCopy.initialRequiredTool;
        } else delete config.workflowStartupRequiredTool;
        // Session workspaces: this turn's config decides. A workspace or an
        // attach result the stored config still holds from an earlier turn
        // must not survive a clear.
        if (!effectiveSerializableConfig.workspace) delete config.workspace;
        for (const key of ["workspaceAttach", "workspaceToolsBlocked", "workspaceCleared", "workflowMilestoneTurn", "toolCompositionTurn", "signalsTurn", "workflowAgentChild", "workflowInsideWorkflow",
            "workflowToolLimit", "workflowContextTrigger", "canReadWorkerDisk", "workspaceHomeAway"] as const) {
            if (!(effectiveSerializableConfig as ManagedSessionConfig)[key]) delete config[key];
        }
        if (effectiveSerializableConfig.toolCeiling) {
            config.workflowToolLimit = config.workflowToolLimit ? config.workflowToolLimit.filter(name =>
                effectiveSerializableConfig.toolCeiling!.includes(name) || effectiveSerializableConfig.toolCeiling!.includes(`custom:${name}`))
                : [...effectiveSerializableConfig.toolCeiling];
        }
        // Review L3: this turn's owns-check is a closure of the runTurn activity; it is used once below and never kept in the
        // saved config (or the warm session's), where it held the whole scope of the session's last turn.
        const workflowContextOwnsCheck = config.workflowContextOwnsCheck;
        delete config.workflowContextOwnsCheck;
        // Section 4.11: with no record, a turn still attaches the deployment's
        // default home folder as its working folder.
        const workspaceAttach = config.workspace || config.workspaceAttach?.homeIsWorkingFolder || config.workspaceAttach?.managedSandboxPinned ? config.workspaceAttach : undefined;
        if (config.workspace && !workspaceAttach) {
            throw new Error(
                `Session ${sessionId} has a workspace but reached getOrCreate without an attach result; `
                + "the runTurn activity attaches the workspace before the session is created or resumed.",
            );
        }
        this.sessionConfigs.set(sessionId, config);

        // Session workspaces: a warm session still bound to another folder (a
        // set or clear since it was created) releases that folder first: its
        // shells are cancelled and the provider is told, before the new
        // resume (docs/proposals/session-workspaces.md 4.5). This runs before
        // the client check below, which drops the warm session when the root
        // changes or the workspace is cleared (review R2).
        {
            const warm = this.sessions.get(sessionId);
            const previousWorkspace = warm?.getWorkspaceState().workspace;
            // What this turn attached. A held folder in it stays: the preamble
            // just attached it again, whatever its role or name now.
            const current = attachedWorkspaceFolders(config);
            const inUse = (folder: { root: string; folder?: string }) => current.some((one) => sameFolder(one, folder));
            if (warm && previousWorkspace && !sameWorkingFolder(previousWorkspace, config.workspace)) {
                await this.releaseWorkspace(sessionId, {
                    reason: "workspace_changed",
                    workerNodeId: this.workspaceWorkerNodeId ?? os.hostname(),
                    lockHeld: true,
                    keep: current,
                });
            } else {
                // The working folder stays (or there is no warm handle): release
                // what is held here and no longer in use, such as a removed or
                // moved extra folder (section 4.10). The handle and its shells
                // stay, so while a shell or task runs the release waits: the
                // shell may be using the folder.
                const stale = this._heldWithHandle(sessionId, warm).filter((folder) => !inUse(folder));
                if (stale.length > 0) {
                    const busy = warm ? await warm.activeBackgroundTasks().catch(() => []) : [];
                    if (busy.length === 0) {
                        await this.releaseWorkspaceFolders(sessionId, stale, {
                            reason: "workspace_changed",
                            workerNodeId: this.workspaceWorkerNodeId ?? os.hostname(),
                        });
                    } else {
                        emitSessionManagerTrace(sessionId, `release of ${stale.length} folder(s) waits: ${busy.length} task(s) running`);
                    }
                }
            }
            this.holdWorkspaceFolders(sessionId, current);
        }

        // ── Catalog model is the source of truth ─────────────────────────
        // The CMS session row's `model` is what the user selected and what
        // every surface displays. If the runtime config disagrees (a create
        // path that dropped the field, a stale snapshot from an older
        // deploy, a CMS-only model edit), complain LOUDLY and adopt the
        // catalog model — a session must never silently run something other
        // than what the catalog says. Adopting before the warm-session check
        // below means requiresModelRebind() also recreates a warm CLI
        // session that was frozen on the wrong model.
        let catalogRow: any = null;
        // A root-only agent needs the catalog to prove the session is top level: with no catalog, it is refused.
        if (!this.sessionCatalog && boundAgentCopy?.rootOnly === true) await this._checkRootOnlyPlacement(sessionId, boundAgentCopy, effectiveSerializableConfig, null);
        if (this.sessionCatalog) {
            catalogRow = lineage?.row ?? null;
            if (spawnBinding) await this.checkSpawnBindingRow(sessionId, catalogRow, spawnBinding);
            if (boundAgentCopy?.rootOnly === true) await this._checkRootOnlyPlacement(sessionId, boundAgentCopy, effectiveSerializableConfig, catalogRow);
            const catalogModel = String(catalogRow?.model || "").trim();
            const configuredModel = String(config.model || "").trim();
            if (config.admittedModel && catalogModel !== config.admittedModel) {
                throw new Error(
                    `Session model changed after provider admission (${config.admittedModel} -> ${catalogModel || "(none)"}); retry the turn for a fresh admission decision.`,
                );
            }
            if (catalogModel && catalogModel !== configuredModel) {
                emitSessionManagerTrace(
                    sessionId,
                    `model mismatch: catalog=${catalogModel} configured=${configuredModel || "(default)"}; catalog wins`,
                    { trace },
                );
                config.model = catalogModel;
                this.sessionConfigs.set(sessionId, config);
                // A provider delete moved this session (catalog row only): expected, not an event.
                if (catalogRow?.modelResolutionSource !== PROVIDER_REMOVED_MODEL_SOURCE) {
                    try {
                        await this.sessionCatalog.recordEvents(sessionId, [{
                            eventType: "session.model_mismatch",
                            data: {
                                catalogModel,
                                configuredModel: configuredModel || null,
                                action: "catalog_model_adopted",
                                message: "Runtime session config disagreed with the session catalog model; the catalog is authoritative and its model was adopted for this turn.",
                            },
                        }]);
                    } catch { /* observability only — never fails the create */ }
                }
            }
        }

        // Resolve model up-front so we can pick the right CopilotClient
        // (per-user GitHub Copilot token) before any session create/resume.
        const registry = this.workerDefaults.modelProviders;
        const effectiveModel = this.normalizeModelRef(config.model) || "";
        const resolvedProvider = registry?.resolve(effectiveModel);
        const baseProviderConfig = this._resolveProviderConfig(effectiveModel);
        const sdkModelName = effectiveModel && registry?.getDescriptor(effectiveModel)?.modelName
            ? registry.getDescriptor(effectiveModel)!.modelName
            : effectiveModel;
        const modelDescriptor = registry && effectiveModel
            ? registry.getDescriptor(effectiveModel)
            : undefined;
        const resolvedReasoningEffort = resolveCopilotReasoningEffort(modelDescriptor, config.reasoningEffort);
        const resolvedContextTier = resolveCopilotContextTier(modelDescriptor, config.contextTier);
        validateCopilotRuntimeSessionInput({
            workingDirectory: workspaceAttach?.path ?? config.workingDirectory,
            reasoningEffort: resolvedReasoningEffort,
            contextTier: resolvedContextTier,
        }, modelDescriptor);
        config.reasoningEffort = resolvedReasoningEffort;
        config.contextTier = resolvedContextTier;

        // `config.reasoningEffort` is passed to the SDK on its own below, and
        // for provider `type: github` that is what works. For a provider
        // declared `type: openai-proxy` the `@github/copilot` child process
        // drops it before the HTTP request is built, so it rides in the
        // provider baseUrl as a path prefix and the proxy at that baseUrl
        // strips it back off. Every other provider type is untouched, and a
        // session with no effort set is untouched.
        //
        // It used to ride in the model NAME. @github/copilot 1.0.79 parses
        // `model:key=value` as its own model-options syntax and rejects
        // unknown keys, so every such turn failed with
        // "Unknown model option key: effort". See
        // applyReasoningEffortToProviderConfig for the measurements.
        const resolvedProviderConfig = baseProviderConfig.provider
            ? {
                ...baseProviderConfig,
                provider: applyReasoningEffortToProviderConfig(
                    baseProviderConfig.provider,
                    modelDescriptor,
                    config.reasoningEffort,
                ),
            }
            : baseProviderConfig;
        config.providerFingerprint = createHash("sha256")
            .update(JSON.stringify(baseProviderConfig.provider ?? {}))
            .digest("hex");

        // The tier and effort were normalized above before validation so stale
        // persisted values cannot reach runtime 1.0.112. Tier-less entries stay
        // absent and let the runtime select the model's preferred settings.

        // Built from the deployment's own catalog — the only place that knows
        // anything about a BYOK model. Deliberately AFTER the tier resolution
        // above: the declared window must match the tier this session actually
        // runs at, and before normalization config.contextTier can still be
        // unset or stale. See the modelCapabilities note at the config object.
        const byokModelCapabilities = buildByokModelCapabilities(modelDescriptor, config.contextTier);
        const sdkOwner: FeatureOwner | null =
            catalogRow?.owner?.provider && catalogRow?.owner?.subject
                ? { provider: catalogRow.owner.provider, subject: catalogRow.owner.subject }
                : (config.sessionOwner?.provider && config.sessionOwner?.subject
                    ? { provider: config.sessionOwner.provider, subject: config.sessionOwner.subject }
                    : null);
        const sdkVersion = resolveCopilotSdkVersion({
            explicit: config.copilotSdkVersion ?? null,
            cache: this.featureFlags ?? null,
            owner: sdkOwner,
            ignoreEnvOverride: config.ignoreCopilotSdkEnvOverride === true,
        });
        config.activeCopilotSdkVersion = sdkVersion;

        // Resolve the per-user GitHub Copilot token only when a catalog
        // is wired in. Skipping the await on the no-catalog path matters
        // for the SessionManager unit tests that exercise lock ordering
        // by counting microtasks before the first `resumeSession()` call.
        const userGithubToken = this.sessionCatalog
            ? await this._resolveSessionGitHubToken(sessionId, config, effectiveModel, catalogRow,
                { owner: lineage?.owner ?? null, identityRestricted: Boolean(identityRestricted) })
            : undefined;
        if (resolvedProvider?.type === "github" && !userGithubToken && !this.githubToken && !resolvedProvider.githubToken) {
            throw Object.assign(
                new Error(
                    "GitHub Copilot key missing or invalid. Set GITHUB_TOKEN on the worker, set your per-user GitHub Copilot key in Admin, or (for system sessions) have an admin store a System key in the Admin Console before using GitHub Copilot models.",
                ),
                { code: "GHCP_KEY_MISSING", status: 400 },
            );
        }
        const modelRouting = sdkVersion === "v2"
            ? buildCopilotV2SessionModelConfig({
                model: sdkModelName || undefined,
                providerId: resolvedProvider?.providerId ?? resolvedProviderConfig.providerId,
                provider: resolvedProviderConfig.provider,
                reasoningEffort: config.reasoningEffort,
                contextTier: config.contextTier,
                modelCapabilities: resolvedProviderConfig.provider ? byokModelCapabilities : undefined,
                githubToken: userGithubToken,
            })
            : null;
        const effectiveSdkModel = sdkVersion === "v2" ? (modelRouting?.model ?? sdkModelName) : sdkModelName;
        config.sdkModelName = sdkModelName || undefined;
        config.canonicalSdkModel = effectiveSdkModel || undefined;
        /** The part of a Copilot session's config that names its model and provider. */
        const sdkModelConfig: Record<string, unknown> = sdkVersion === "v2"
            ? {
                ...(effectiveSdkModel ? { model: effectiveSdkModel } : {}),
                github: modelRouting!.github,
                ...(modelRouting!.inference ? { inference: modelRouting!.inference } : {}),
            }
            : {
                model: sdkModelName,
                ...(resolvedProviderConfig.provider && byokModelCapabilities
                    ? { modelCapabilities: byokModelCapabilities }
                    : {}),
                ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
                ...(config.contextTier ? { contextTier: config.contextTier } : {}),
                ...(resolvedProviderConfig.provider ? { provider: resolvedProviderConfig.provider } : {}),
            };

        const byokOpenAi = needsByokRequestCompatibility(resolvedProviderConfig.provider);
        const copilotIntegrationId = !byokOpenAi && resolvedProvider?.type === "github"
            ? resolvedProvider.copilotIntegrationId
            : undefined;
        const copilotIntegrationTypeId = copilotIntegrationId ? resolvedProvider?.copilotIntegrationTypeId : undefined;
        const desiredClientKey = this._buildPoolKey({
            sdkVersion,
            byokOpenAi,
            token: userGithubToken,
            copilotIntegrationId,
            copilotIntegrationTypeId,
            workspaceRoot: workspaceAttach?.root,
        });
        const previousClientKey = this.sessionClientKeys.get(sessionId);
        const previousV2Routing = this.sessionModelRoutings.get(sessionId);
        const v2TokenChanged = sdkVersion === "v2"
            && previousClientKey === desiredClientKey
            && previousV2Routing !== undefined
            && (previousV2Routing.github?.token ?? undefined) !== (modelRouting?.github?.token ?? undefined);
        if ((previousClientKey !== undefined && previousClientKey !== desiredClientKey) || v2TokenChanged) {
            // The credential, SDK version, or native/BYOK transport changed since we last
            // warmed this session. Tear down the
            // warm handle so the resume path below binds to the right
            // CopilotClient. The session state on disk is reusable — we
            // only drop the in-memory CopilotSession.
            const existingWarm = this.sessions.get(sessionId);
            if (existingWarm) {
                emitSessionManagerTrace(
                    sessionId,
                    `copilot credential, SDK version, or provider transport changed; recycling warm session onto new client`,
                    { trace },
                );
                await this._cancelAndDisconnect(sessionId, existingWarm, "a client change");
                this._forgetWarmSession(sessionId);
            }
        }
        let client = await this.ensureClient(userGithubToken, byokOpenAi, workspaceAttach?.root, sdkVersion, copilotIntegrationId, copilotIntegrationTypeId);
        // A client taken from the pool cannot be retiring, but one stopped
        // between that and this point must not be used: take a fresh one.
        while (this.retiringClients.has(client)) client = await this.ensureClient(userGithubToken, byokOpenAi, workspaceAttach?.root, sdkVersion, copilotIntegrationId, copilotIntegrationTypeId);
        leases?.push(this._leaseClient(client));
        this.sessionClientKeys.set(sessionId, desiredClientKey);
        this.sessionSdkVersions.set(sessionId, sdkVersion);
        if (sdkVersion === "v2" && modelRouting) {
            this.sessionModelRoutings.set(sessionId, modelRouting);
        } else {
            this.sessionModelRoutings.delete(sessionId);
        }
        const sessionDir = path.join(this.sessionStateDir, sessionId);

        // Merge user tools with system tool definitions (wait, ask_user, sub-agent tools)
        // so the LLM sees them at session creation time.
        if (!this.factStore) {
            throw new Error(
                "PilotSwarm invariant violated: factStore must be initialized before creating sessions.",
            );
        }
        // Tuner sessions are read-only by design — no spawn / message / cancel.
        // The old read-only tuner had its mutating tools stripped here. The
        // Agent Manager that replaces it is deliberately NOT read-only — its
        // whole purpose is to change agents — so the strip applies only to the
        // legacy id, and dies with it.
        const isTunerSession = effectiveSerializableConfig.agentIdentity === "agent-tuner";
        const isSystemWorkflowManager = this._isSystemWorkflowManagerSession({
            sessionId,
            agentIdentity: effectiveSerializableConfig.agentIdentity,
            boundAgentName: effectiveSerializableConfig.boundAgentName,
            agentId: catalogRow?.agentId,
        });
        // The session's durable capability state: package selections, loads by path and its Workflows flag. Read once, before
        // the declarations, which depend on the flag (Workflows on demand).
        const readState = async (): Promise<CapabilityState> => workflowBinding && !spawnBinding ? workflowBinding.capabilities : this.sessionCatalog?.getSessionCapabilities
            ? this.sessionCatalog.getSessionCapabilities(options?.workflowTools?.parentSessionId ?? sessionId) : { revision: 0, selections: [] };
        // Preserve the no-catalog scheduling path: getOrCreate historically
        // reaches the SDK resume call after one lock-acquisition microtask.
        // Capability persistence exists only with a catalog, so do not add
        // otherwise-useless async boundaries to standalone managers.
        const ownCapabilities = options?.workflowTools?.capabilities ?? (this.sessionCatalog?.getSessionCapabilities
            ? await readState()
            : { revision: 0, selections: [] });
        const desiredCapabilities = agentBinding ? { ...ownCapabilities, selections: agentBinding.capabilities.selections } : ownCapabilities;
        const workflowFlags = {
            // An owner-bound session gets no Workflow tools, guidance, skills or scheduling hint, unless its tree runs its own Workflows.
            restricted: isTunerSession || effectiveSerializableConfig.agentIdentity === "regen-distiller" || isSystemWorkflowManager,
            manager: holdsManagerBundle(effectiveSerializableConfig.agentIdentity),
            workflowTools: Boolean(options?.workflowTools),
            ownsCheck: workflowContextOwnsCheck,
        };
        if ((boundAgentCopy?.workflows?.length ?? 0) > 0) config.workflowContextTrigger = "lasting";
        // Review LOCK-1: the fixed cases are decided without an await (the no-catalog path above keeps its one microtask).
        const workflowDecision = this._workflowContextModeFixed(config, workflowFlags)
            ?? await this._workflowContextMode(sessionId, config, desiredCapabilities, workflowFlags);
        const workflowContext = workflowDecision.mode;
        config.workflowContext = workflowContext;
        const mutatingSystemToolNames = new Set(["send_session_message", "reply_session_message", "draw_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "use_package", "load_agent",
    "update_canvas"]);
        const userTools = config.tools ?? [];
        // Canvas tools are declared for EVERY session — sub-agents draw
        // their own canvases (slots 1-10), independent of the parent's.
        // Session workspaces: the workspace tools (set_session_workspace,
        // get_session_workspace, load_agent) are declared only for a session
        // that has a workspace or default folders, or whose agent lists
        // set_session_workspace in its tools. Everything else is unchanged.
        const workspaceTools = !isTunerSession && !config.workspaceToolsBlocked && (Boolean(config.workspace)
            || config.workspaceDefaults !== undefined
            // Section 4.11: a session that has only the deployment's default folders has folders too.
            || Boolean(config.workspaceAttach ?? config.workspaceHomeAway)
            || (effectiveSerializableConfig.toolNames ?? []).includes("set_session_workspace")
            || (boundAgentCopy?.toolNames ?? []).includes("set_session_workspace"));
        if (workspaceTools) config.workspaceTools = true;
        else delete config.workspaceTools;
        const systemTools = ManagedSession.systemToolDefs({
            agentIdentity: effectiveSerializableConfig.agentIdentity,
            ...(workspaceTools ? { workspaceTools: true } : {}),
            ...(config.signalsTurn === true ? { signals: true } : {}),
            sdkVersion,
        }).filter((tool: any) => (!isTunerSession || !mutatingSystemToolNames.has(tool.name))
            && (config.workflowInsideWorkflow !== true || tool.name !== "set_session_workspace"))
            // Where Workflow scripts run, cron and cron_at keep their default wording plus one sentence: a check a script can do
            // belongs in a Workflow's wait loop (owner 2026-11-08T16:55Z). Where scripts do not run every description is main's.
            .map((tool: any) => (this.workflowScriptsEnabled && !isTunerSession
                ? workflowAwareSchedulingTool(tool, workflowContext) : tool));
        const readOnlyTunerSubAgentToolNames = new Set(["check_agents", "list_sessions"]);
        // Workflow: a 1.0.83 turn (a workflow request turn) is declared the milestone's workflow tools and
        // respond_session_request, and an agent state's own child complete_workflow_node, as the turn's handlers take them.
        // Issue #570 (Option A): sessions inside a Workflow receive built-in Workflow tools for their own Workflows.
        const subAgentTools = ManagedSession.subAgentToolDefs({
            ...(config.toolCompositionTurn === true ? { toolComposition: true } : {}),
            ...(workspaceTools ? { workspaceTools: true } : {}),
            ...(config.workflowMilestoneTurn === true ? { workflowMilestone: true } : {}),
            ...(config.workflowAgentChild === true ? { workflowAgentChild: true } : {}),
            ...(config.workflowInsideWorkflow === true ? { workflowInsideWorkflow: true } : {}),
            workflowContext,
            // A session whose Workflows are on demand keeps enable_workflows declared once they are on, so a later call is
            // answered "already on" instead of the CLI's "does not exist" (a Failed row in the session).
            ...(workflowDecision.onDemand ? { workflowOnDemand: true } : {}),
        })
            // Workflows are always on (owner 2026-11-08T08:03Z): every other session is declared the workflow tools. Script nodes
            // are refused at save and Start where this worker runs no scripts.
            .filter((tool: any) => !isTunerSession || readOnlyTunerSubAgentToolNames.has(tool.name));
        // In a user session tree the facts, graph and skill-search tools follow the identity's declared facts: off, they
        // refuse with IDENTITY_FACTS_DISABLED. Canvas KV and canvas apps follow its declaration the same way. Display-only
        // canvases inside the tree, when the identity declares them, need the catalog's identity lookup, which the canvas
        // handlers enforce with.
        config.identityTreeCanvas = identityRestricted && identityFeatures.canvas && typeof (this.sessionCatalog as any)?.getSessionIdentity === "function";
        config.identityTreeWorkflows = identityTreeWorkflows;
        config.identityTreeFacts = identityRestricted && identityFeatures.facts === "on";
        config.identityTreeCanvasActions = identityRestricted && identityFeatures.canvasActions === true;
        config.identityTreeCanvasKv = identityRestricted && identityFeatures.canvasKv === true;
        config.identityTreeCanvasApps = identityRestricted && identityFeatures.canvasApps === true;
        const identityFactsOff = identityRestricted && !identityTreeSettingFlags(config).facts;
        const factTools = this._createSessionFactTools({
            agentIdentity: effectiveSerializableConfig.agentIdentity,
            isCrawler: effectiveSerializableConfig.isCrawler === true || effectiveSerializableConfig.isHarvester === true,
            factsDisabled: identityFactsOff,
        }).filter((tool: any) => !isTunerSession || tool.name === "read_facts" || tool.name === "facts_search" || tool.name === "facts_similar" || tool.name === "search_skills");
        // Graph tools (07 P4) — registered ONLY when a graph store is configured.
        // Reader tools AND graph write/delete go to every session (so any agent
        // can incorporate into the SHARED graph) EXCEPT the read-only agent-tuner;
        // the crawl queue stays app-crawler-role + facts-manager only; graph_stats
        // to facts-manager + agent-tuner. Tuner never gets a mutating tool.
        const graphTools = this._createSessionGraphTools({
            agentIdentity: effectiveSerializableConfig.agentIdentity,
            isCrawler: effectiveSerializableConfig.isCrawler === true || effectiveSerializableConfig.isHarvester === true,
            factsDisabled: identityFactsOff,
        });
        // Resolve this session's ToolsSandbox kind ONCE from the
        // already-fetched `catalogRow.toolsSandboxKind` (0 extra SQL queries on real CMS) before
        // building `inspectTools` and `toolsSandboxTools`, so both `create_agent_session`'s
        // `toolsSandbox` parameter and the sandbox tools of a management agent obey the single gate:
        //   offerToolsSandboxSurface = (hasManagedProvider && the owner's flag) || kind === "dedicated" || kind === "shared".
        const rowLifetimeId: string | null = typeof catalogRow?.lifetimeId === "string" ? catalogRow.lifetimeId : null;
        config.sessionLifetimeId = rowLifetimeId;
        const hasRowKind = catalogRow !== null && typeof catalogRow === "object" && Object.prototype.hasOwnProperty.call(catalogRow, "toolsSandboxKind");
        const rowKind = hasRowKind ? (catalogRow as any).toolsSandboxKind : undefined;
        const cachedKind = this.sessionSandboxKindCache.get(sessionId);
        const cachedMatches = cachedKind !== undefined && cachedKind.lifetimeId === rowLifetimeId;

        let resolvedSessionSandboxKind: "null" | "dedicated" | "shared" | null = null;
        let preloadedSessionSandboxBinding: import("./tools-sandbox-journal.js").ToolsSandboxAuthorityBindingRow | null = null;
        let deferredSandboxKindError: ToolsSandboxError | null = null;

        if (hasRowKind) {
            if (rowKind === "null" || rowKind === "dedicated" || rowKind === "shared") {
                resolvedSessionSandboxKind = rowKind;
                this.sessionSandboxKindCache.set(sessionId, { lifetimeId: rowLifetimeId, kind: rowKind });
                config.toolsSandboxKind = rowKind;
            } else {
                deferredSandboxKindError = new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${sessionId}" has missing or invalid ToolsSandbox binding kind (${String(rowKind)}).`,
                });
            }
        } else if (cachedMatches && cachedKind.kind === "null") {
            resolvedSessionSandboxKind = "null";
        } else if (!this.toolsSandboxRuntime && config.toolsSandboxKind === "null") {
            resolvedSessionSandboxKind = "null";
            this.sessionSandboxKindCache.set(sessionId, { lifetimeId: rowLifetimeId, kind: "null" });
        } else if (!this.toolsSandboxRuntime && config.toolsSandboxKind && config.toolsSandboxKind !== "null") {
            resolvedSessionSandboxKind = config.toolsSandboxKind;
            deferredSandboxKindError = new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Managed session "${sessionId}" (${config.toolsSandboxKind}) cannot open because no ToolsSandbox runtime is wired on this worker.`,
            });
        } else if (this.toolsSandboxRuntime && this.toolsSandboxDispatcher) {
            preloadedSessionSandboxBinding = await this.toolsSandboxRuntime.authority.requireSessionSandboxBinding(sessionId);
            resolvedSessionSandboxKind = preloadedSessionSandboxBinding.kind;
            this.sessionSandboxKindCache.set(sessionId, { lifetimeId: rowLifetimeId ?? preloadedSessionSandboxBinding.lifetimeId, kind: preloadedSessionSandboxBinding.kind });
            config.toolsSandboxKind = preloadedSessionSandboxBinding.kind;
        } else if (typeof (this.sessionCatalog as any)?.requireSessionSandboxBinding === "function") {
            const checkedBinding = catalogRow === null && typeof (this.sessionCatalog as any)?.getSessionSandboxBinding === "function"
                ? await (this.sessionCatalog as any).getSessionSandboxBinding(sessionId)
                : await (this.sessionCatalog as any).requireSessionSandboxBinding(sessionId);
            if (!checkedBinding) {
                resolvedSessionSandboxKind = "null";
            } else if (typeof checkedBinding.kind !== "string") {
                deferredSandboxKindError = new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${sessionId}" ToolsSandbox binding is missing or unreadable.`,
                });
            } else {
                resolvedSessionSandboxKind = checkedBinding.kind as "null" | "dedicated" | "shared";
                this.sessionSandboxKindCache.set(sessionId, { lifetimeId: rowLifetimeId ?? checkedBinding.lifetimeId ?? null, kind: resolvedSessionSandboxKind });
                config.toolsSandboxKind = resolvedSessionSandboxKind;
                if (resolvedSessionSandboxKind !== "null") {
                    deferredSandboxKindError = new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Managed session "${sessionId}" (${resolvedSessionSandboxKind}) cannot open because no ToolsSandbox runtime is wired on this worker.`,
                    });
                }
            }
        } else {
            resolvedSessionSandboxKind = "null";
        }
        const offerToolsSandboxSurface = this._offersToolsSandboxes(catalogRow?.owner, resolvedSessionSandboxKind);
        config.offerToolsSandboxTools = offerToolsSandboxSurface;

        const inspectTools = this.sessionCatalog
            ? createInspectTools({
                catalog: this.sessionCatalog,
                agentIdentity: effectiveSerializableConfig.agentIdentity,
                duroxideClient: this._duroxideClient ?? undefined,
                factStore: this.factStore ?? undefined,
                // The viewer spine. Inspect tools act as this session's OWNER,
                // never as "whatever the model asked for" — resolved per
                // invocation so a role change lands on the next turn instead
                // of outliving the session. See createInspectTools' docstring.
                resolveViewer: () => this._resolveInspectViewer(sessionId),
                // The write bundle attaches patch artifacts to THIS session,
                // so a human reviews the proposed change where the
                // conversation that produced it already is.
                artifactStore: this.artifactStore ?? null,
                sessionId,
                // OF-S2-7 review D8: a Workflow card's model hint may not name a model of this worker's configured catalog.
                knownModelNames: () => catalogModelNames(this.workerDefaults.modelProviders),
                // Names a package may not define: every worker drops a package
                // definition of a deployment catalog server at load.
                reservedMcpServerNames: [...new Set([
                    ...(this.workerDefaults.deploymentMcpNames ?? []),
                    ...(this.workerDefaults.mcpAllowedAgents?.keys() ?? []),
                ])],
                ...(offerToolsSandboxSurface ? { includeToolsSandboxSelection: true } : {}),
                hasManagedToolsSandboxProvider: () => this._hasManagedToolsSandboxProvider(),
            })
            : [];
        // Provider budgets. Declared by managed-session for the two Token
        // Manager identities; the real handlers need a catalog, which only
        // this class has, so they are attached here — a declared tool with no
        // handler is dropped by the CLI and hangs the turn.
        const providerTools = this.sessionCatalog?.providers
            && holdsProviderTools(effectiveSerializableConfig.agentIdentity)
            ? createProviderTools({
                catalog: this.sessionCatalog,
                duroxideClient: this._duroxideClient ?? undefined,
                // Resolved per invocation, as a session outlives the role
                // that created it. The cluster Token Manager acts with
                // cluster authority; the personal one acts as the session's
                // OWNER, and the database refuses the rest.
                resolveViewer: () => this._resolveProviderViewer(
                    sessionId, effectiveSerializableConfig.agentIdentity),
                // The runtime registry is keyed by PROVIDER name, which is
                // exactly what these actions name, and each entry keeps the
                // `type` its template declared.
                providerUsesWorkloadIdentity: (providerName: string) => providerTypeUsesWorkloadIdentity(
                    this.workerDefaults.modelProviders
                        ?.getModelsByProvider()
                        .find((group) => group.providerId === providerName)
                        ?.type),
                // The provider-type catalog, for the Cluster Decision Default's exact-model check (read per call).
                providerTypes: () => this.modelProviderTypes,
            })
            : [];
        // Service sessions (tree-scoped machinery, e.g. the regen distiller)
        // declare ONLY their user tools (the transcript pager): no system,
        // sub-agent, fact, inspect, or graph tools. Mirrors the per-turn gate
        // in managed-session.ts runTurn — hard exclusion beats instructions.
        const isServiceSession = effectiveSerializableConfig.agentIdentity === "regen-distiller";
        const isManagementAgentForAdmin = holdsToolsSandboxAdminTools(effectiveSerializableConfig.agentIdentity);
        // Preserve main's exact throw semantics for featureTools and motdTools:
        // an unreadable/absent owner on a management agent with features enabled fails the turn.
        const featureViewer = this.sessionCatalog?.features && isManagementAgentForAdmin
            ? await this._resolveFeatureViewer(sessionId)
            : null;
        const featureTools = featureViewer?.isAdmin === true
            ? createFeatureTools(this.sessionCatalog!.features!, () => this._resolveFeatureViewer(sessionId)) : [];
        const motdViewer = this.sessionCatalog?.motds
            && ["agent-manager", "generic-superagent"].includes(effectiveSerializableConfig.agentIdentity ?? "")
            ? (featureViewer ?? await this._resolveFeatureViewer(sessionId)) : null;
        const motdTools = this.sessionCatalog?.motds && motdViewer
            ? createMotdTools(this.sessionCatalog.motds, () => this._resolveFeatureViewer(sessionId),
                (image, viewer) => readMotdArtifactPicture({ artifactStore: this.artifactStore, sessionCatalog: this.sessionCatalog, adminScope: this.adminScope },
                    sessionId, image, viewer), { includeAdmin: motdViewer.isAdmin }) : [];
        const nativeOwner = catalogRow?.owner ?? null;
        const isSystemPrincipalOwner = Boolean(
            nativeOwner
            && nativeOwner.provider === SYSTEM_USER_PRINCIPAL.provider
            && nativeOwner.subject === SYSTEM_USER_PRINCIPAL.subject,
        );
        const hasHumanOwner = Boolean(nativeOwner?.provider && nativeOwner.subject && !isSystemPrincipalOwner);
        // The tools that manage sandboxes are for people and for the management agents, which already act on other
        // sessions of their owner. An ordinary agent uses its sandbox and gets none of them: whoever can write in its
        // session would reach every sandbox and session of the owner.
        // - A management agent of a person gets the 8 owner tools, that of an administrator the admin tools too.
        // - Ownerless (no-auth), system and System-principal-child sessions get none.
        const catalogHasToolsSandbox = Boolean(
            this.sessionCatalog && typeof (this.sessionCatalog as any).getToolsSandbox === "function",
        );
        let toolsSandboxTools: Tool<any>[] = [];
        if (offerToolsSandboxSurface && catalogHasToolsSandbox && isManagementAgentForAdmin && !catalogRow?.isSystem && hasHumanOwner) {
            const sandboxAdminViewer = featureViewer ?? await this._resolveFeatureViewer(sessionId).catch(() => null);
            const allowAdminTools = sandboxAdminViewer?.isAdmin === true;
            const sbService = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(this.sessionCatalog),
                providerRegistry: this.toolsSandboxProviderRegistry,
                workspaceProvider: this.workspaceProvider,
                adminRegistry: this.adminContributionRegistry,
            });
            toolsSandboxTools = declareBuiltinToolIdentities(createToolsSandboxTools({
                service: sbService,
                resolveCaller: () => this._resolveToolsSandboxCaller(sessionId, { allowAdmin: allowAdminTools }),
                hasOtherWriter: () => this.sessionCatalog!.hasOtherWriter(sessionId),
                includeAdmin: allowAdminTools,
            }));
        }
        // Handler refresh alone cannot change the CLI's tool declarations.
        // Role transitions must recreate the warm SDK handle at the next turn.
        config.featureToolFingerprint = createHash("sha256")
            .update(JSON.stringify([...featureTools, ...motdTools, ...toolsSandboxTools].map(({ name, description, parameters }) => ({ name, description, parameters }))))
            .digest("hex");
        // An unreadable owner must not bypass a user-level OFF by resolving
        // cluster policy. Ownerless resolution is only for standalone managers.
        // An always-on flag has no user-level OFF: it is on for every owner,
        // with or without a feature cache. System, service and tuner sessions
        // stay excluded below.
        const nativeOwnerKnown = !this.sessionCatalog || Boolean(nativeOwner?.provider && nativeOwner?.subject);
        config.nativeFeatureAllowed = () => isAlwaysOn("copilot.native_tasks") || (nativeOwnerKnown
            && (this.featureFlags?.resolve("copilot.native_tasks", nativeOwner, { fallback: false }).enabled ?? false));
        const nativeEnabled = this.workerDefaults.nativeSubagents === "sync" && config.nativeFeatureAllowed()
            && !catalogRow?.isSystem && !isServiceSession && !isTunerSession && identitySession.nativeSubagents
            && config.promptLayering?.kind !== "pilotswarm-system-agent"
            && (!agentCeiling || agentCeiling.includes("task"));
        config.nativeSubagents = nativeEnabled ? "sync" : "off";
        config.identityRestricted = identityRestricted;
        config.identitySessionPolicy = identitySession;
        // The trusted caller of every tool call in this session: its stored identity (tool-identity-check.ts).
        config.resolveToolCallerIdentity = () => this._toolCallerIdentityId(sessionId);
        // Requirement 16: list_logical_identities reads only this durable session's persisted state, on every call.
        config.resolveLogicalIdentityCatalog = () => this._logicalIdentityCatalog(sessionId);
        if (identityRestricted) {
            // Display name and UPN only, for the session notice: the tree's owner when this row has none.
            const principal = catalogRow?.owner?.subject ? catalogRow.owner
                : lineage?.owner ?? null;
            config.identityPrincipal = { displayName: principal?.displayName ?? null, email: principal?.email ?? null };
        } else {
            delete config.identityPrincipal;
        }
        config.baseAgentPolicy = resolveBaseAgentPolicy(this.featureFlags, nativeOwnerKnown ? nativeOwner : null, nativeEnabled);
        const unlessService = <T,>(tools: T[]): T[] => (isServiceSession ? [] : tools);
        // The agent decide tool (docs/proposals/agent-decide-tool.md): every session with the system tool layer, on a worker
        // with a Decision host. Service sessions get none; tool ceilings and Workflow tool limits cut it like any tool.
        const decideHost = this.decideToolHost;
        const decideReader = this.decideCatalogReader;
        const decideTools = decideHost && decideReader && !isServiceSession
            ? [createDecideTool({
                sessionId,
                agentId: effectiveSerializableConfig.agentIdentity ?? catalogRow?.agentId ?? null,
                host: decideHost,
                readCatalog: decideReader,
                warn: (message: string) => console.warn(`[SessionManager] decide session=${sessionId}: ${message}`),
            })]
            : [];
        const SYSTEM_TOOL_NAMES = new Set([
            ...systemTools, ...subAgentTools, ...factTools, ...inspectTools, ...graphTools, ...providerTools, ...toolsSandboxTools,
        ].map((t: any) => t.name).concat(FEATURE_OPERATION_SPECS.map(spec => spec.name), MOTD_OPERATION_SPECS.map(spec => spec.name),
            ...TOOLS_SANDBOX_TOOL_NAMES,
            DECIDE_TOOL_NAME));
        const memorySource = spawnBinding ? this.inMemoryCapabilitySource(spawnBinding) : null;
        const getSources = () => [...this.workflowSources(workflowSnapshot),
            ...(memorySource ? [memorySource] : [])];
        const workflowSelections = (binding: WorkflowToolBinding) => binding.capabilities.selections.map(selection => {
            const source = getSources().find(item => item.id === selection.sourceId);
            if (source?.source !== "static") return selection;
            // bindCapabilities rejects a whole selection on one missing export. The call guard owns that refusal.
            return { ...selection, sourceRef: undefined, tools: selection.tools.filter(name => source.tools.has(name)),
                mcpServers: selection.mcpServers.filter(name => Object.hasOwn(source.mcpServers, name)) };
        });
        // ASME-ATTACH: discovery reads the sources as the session's caller sees them (capabilityDiscoverySources, below).
        const capabilityCatalog = new CapabilityCatalog(() => capabilityDiscoverySources(), this.factStore, this.workerDefaults.reservedFactPrefixes ?? []);
        const capabilityAgent: McpAllowlistAgent | null = boundAgentCopy?.descriptor ? {
            name: boundAgentCopy.descriptor.name,
            namespace: boundAgentCopy.namespace,
            packageId: boundAgentCopy.packageId,
            packageScope: boundAgentCopy.packageScope,
        } : null;
        // The package a server's definition comes from: the bound agent's own, or the attached one's (two may share a name).
        const mcpServerPackages = new Map<string, string>(boundAgentCopy?.packageId
            ? [...agentOwnMcpNames].map(name => [name, boundAgentCopy!.packageId!] as const) : []);
        for (const [server, sourceId] of Object.entries(agentBinding?.mcpSources ?? {})) {
            const pinnedSource = getSources().find(source => source.id === sourceId);
            const pinned = pinnedSource?.mcpServers[server];
            if (!pinned) {
                delete effectiveMcpServers[server];
                continue;
            }
            const { allowedAgents, ...serverConfig } = pinned;
            if (allowedAgents && !mcpAllowlistAdmits(allowedAgents, capabilityAgent)) {
                delete effectiveMcpServers[server];
                continue;
            }
            effectiveMcpServers[server] = { ...serverConfig };
            // Its rows are its source's, whichever package the bound agent is from.
            if (pinnedSource!.source !== "static" && pinnedSource!.packageId) mcpServerPackages.set(server, pinnedSource!.packageId);
            else mcpServerPackages.delete(server);
        }
        // A session keeps only the servers whose identityContexts list its exact bound identity (mcpServerCaller below).
        // An identity session gets no capability attachment.
        const mcpRelay = this.workerDefaults.identityMcpRelay?.() ?? null;
        // Each admitted server paired with the credential target it was admitted with (undefined: no relay) and with its
        // catalog definition. The relay opens later, after a warm teardown, and the worker's catalog may change meanwhile
        // (RELAY-01).
        const admittedMcpTargets = new Map<string, string | undefined>();
        const admittedMcpDefinitions = new Map<string, string | undefined>();
        const catalogMcpDefinition = (server: string): string | undefined => {
            const agentServers = !effectiveSerializableConfig.boundAgentName || !boundAgentCopy
                ? undefined
                : boundAgentCopy.packageId
                    ? this.workerDefaults.agentMcpServers?.[packageAgentKey(boundAgentCopy.packageId, effectiveSerializableConfig.boundAgentName)]
                    : this.workerDefaults.agentMcpServers?.[effectiveSerializableConfig.boundAgentName];
            const definition = agentServers?.[server] ?? this.workerDefaults.baseMcpServers?.[server];
            return definition === undefined ? undefined : JSON.stringify(definition);
        };
        // Admission runs twice: here, and again after the capability pass, which awaits the owner lookup. A server keeps
        // the credential target and definition its first check recorded; a later check may add a relay requirement but
        // never clears one, so a catalog refresh in between cannot start a relayed server plain (RELAY-01).
        // IDENT-MANIFEST: a server is offered only the methods whose own (canonical server, wire name) row admits the
        // session's caller, within the server's configured tools (unless "*"); a method without a row is never offered, and
        // a server left with none is not offered at all. A STDIO server whose methods declare more than one runAs is not
        // offered. The hooks check every call again (withToolIdentityDeny).
        const mcpCallerIdentityId = await this._toolCallerIdentityId(sessionId).catch(() => null);
        // ASME-DELEAK 3b: MCP membership and methods are decided for the session's bound name (bindingOf), never its mode.
        const mcpServerCaller = await this._mcpCallerIdentityId(sessionId).catch(() => null);
        const mcpDefaultId = identityRegistry().defaultIdentity().id;
        const mcpServed = (server: string) => mcpServerServesIdentity(this.workerDefaults.mcpIdentityContexts, server, mcpServerCaller, mcpDefaultId);
        const identityContext: IdentityToolPolicyContext = config.workflowAgentChild ? "workflow-agent-step" : catalogRow?.parentSessionId ? "sub-agent" : "root";
        // A feature flag left unset on the config is off (identityTreeSettingFlags).
        const identityFlags = { canvas: config.identityTreeCanvas === true, ...identityTreeSettingFlags(config),
            workflows: config.identityTreeWorkflows === true, delegatedApp: true };
        // ASME-ATTACH: a capability tool (deployment or package) is decided for an owner-bound session by the same manifest
        // rule as its offers and calls. Discovery shows a tool only when the caller's row admits it and it is not denied;
        // use_package and the binding of stored selections also need a route that runs it as the caller. Anything else
        // (no such tool included, so a hidden tool cannot be told from a missing one) is TOOL_CALLER_DENIED.
        // SESSION-TOOL-BIND: every offer below and every call checks the view this turn's tools were composed with.
        const sessionToolBinding = sessionToolView;
        config.sessionToolBinding = sessionToolBinding;
        const capabilityToolVisible = (tool: any): boolean => {
            const binding = toolIdentityBinding(tool, sessionToolBinding);
            return evaluateToolIdentity({ binding, callerIdentityId: mcpCallerIdentityId, tool: tool?.name,
                undeclared: binding === null && !isBuiltinToolDefinition(tool) }).ok && identityToolOffered(tool?.name);
        };
        const capabilityToolDecision: IdentityCapabilityToolDecision = (name, tool: any) => {
            if (!mcpCallerIdentityId) return { ok: false, code: IDENTITY_LOOKUP_UNAVAILABLE, message: "The session identity could not be established." };
            if (tool && tool.name === name && capabilityToolVisible(tool) && identityToolRunnable(name, identityContext, identityFlags, mcpCallerIdentityId)) return { ok: true };
            const shown = String(name).replace(/[^A-Za-z0-9_.:/-]/g, "").slice(0, 120);
            return { ok: false, code: TOOL_CALLER_DENIED, message: `Identity '${mcpCallerIdentityId}' cannot call '${shown}'.` };
        };
        const capabilityDiscoverySources = (): CapabilitySource[] => identityRestricted
            ? identityDiscoverySources(getSources(), capabilityToolVisible) : getSources();
        const identityDroppedMcpServers = new Set<string>();
        const mcpCanonicalIds = new Map<string, string | null>();
        const canonicalMcpServerId = (server: string): string | null => {
            if (mcpCanonicalIds.has(server)) return mcpCanonicalIds.get(server)!;
            let id: string | null;
            try {
                // The sources this session binds from: an attached published package's server is "pkg:<packageId>/<name>".
                const sources = this.workerDefaults.getCapabilitySources?.() ?? [];
                if (this.workerDefaults.mcpCanonicalServerId) id = this.workerDefaults.mcpCanonicalServerId(server, sources, mcpServerPackages.get(server));
                else if (!this.workerDefaults.deploymentMcpNames || this.workerDefaults.deploymentMcpNames.has(server)) id = server;
                else {
                    const from = mcpServerPackages.get(server);
                    const source = sources.find(candidate => candidate.source !== "static" && candidate.packageId && (!from || candidate.packageId === from)
                        && Object.hasOwn(candidate.mcpServers ?? {}, server));
                    id = source?.packageId ? mcpCanonicalServerIdFor(server, source.packageId) : null;
                }
            } catch { id = null; }
            mcpCanonicalIds.set(server, id);
            return id;
        };
        const mcpOfferedTools = (server: string, definition: { tools?: unknown; command?: unknown } | undefined): string[] => {
            const canonical = canonicalMcpServerId(server);
            if (!canonical) return [];
            if (typeof definition?.command === "string") {
                const conflict = mcpStdioRunAsConflict(canonical);
                if (conflict) {
                    console.warn(`[SessionManager] MCP server "${server}" not offered: ${conflict}`);
                    return [];
                }
            }
            const configured = definition?.tools;
            const listed = Array.isArray(configured) ? configured.filter((t): t is string => typeof t === "string") : [];
            // No tools list, or "*": the rows alone decide; a list narrows them.
            const any = !Array.isArray(configured) || listed.includes("*");
            return mcpDeclaredToolNames(canonical).filter(tool => (any || listed.includes(tool))
                && mcpToolIdentityDecision({ server: canonical, tool, callerIdentityId: mcpServerCaller }).ok);
        };
        const keepContextMcpServers = () => {
            for (const server of Object.keys(effectiveMcpServers)) {
                const offered = mcpServed(server)
                    ? mcpOfferedTools(server, effectiveMcpServers[server] as { tools?: unknown; command?: unknown } | undefined) : null;
                if (offered === null) delete effectiveMcpServers[server];
                else if (offered.length === 0) {
                    identityDroppedMcpServers.add(server);
                    delete effectiveMcpServers[server];
                }
                // An owner-bound session's server that needs the owner's credential runs only through the relay: without it, none.
                else if (identityRestricted && this.workerDefaults.mcpCredentialTargets?.has(server) && !mcpRelay) {
                    console.warn(`[SessionManager] MCP server "${server}" needs the identity relay, which is not available on this worker; dropped.`);
                    delete effectiveMcpServers[server];
                } else {
                    effectiveMcpServers[server] = { ...(effectiveMcpServers[server] as object), tools: offered } as typeof effectiveMcpServers[string];
                    if (admittedMcpTargets.get(server) === undefined) {
                        admittedMcpTargets.set(server, this.workerDefaults.mcpCredentialTargets?.get(server));
                    }
                    if (!admittedMcpDefinitions.has(server)) admittedMcpDefinitions.set(server, catalogMcpDefinition(server));
                    continue;
                }
                admittedMcpTargets.delete(server);
                admittedMcpDefinitions.delete(server);
            }
        };
        keepContextMcpServers();
        const originalMcp = { ...effectiveMcpServers };
        const originalTools = [...userTools, ...systemTools, ...subAgentTools, ...factTools, ...inspectTools, ...graphTools, ...providerTools, ...featureTools, ...motdTools,
            ...toolsSandboxTools, ...decideTools];
        const getOwner = async () => this.sessionCatalog ? (await this._readTurnLineage(sessionId)).owner : null;
        const capabilityOwner = options?.workflowTools && admissionRow?.owner
            ? admissionRow.owner : lineage?.owner ?? null;
        let agentGranted: ReadonlySet<string> | undefined;
        if (spawnBinding) agentGranted = new Set(spawnBinding.tools.map(tool => tool.name));
        if (agentBinding && options?.workflowAgentTools) {
            const store = this.sessionCatalog?.workflowStore?.();
            if (!store) throw new WorkflowToolAuthorityError("Workflow agent tool authority is unavailable.");
            agentGranted = agentBinding.agentStepStateId ? new Set(agentBinding.tools.map(tool => tool.name))
                : workflowAgentGrantedToolNames(agentBinding, getSources(),
                    await store.readAgentToolGrant(options.workflowAgentTools.nodeExecutionId));
        }
        const selections = agentBinding ? workflowAgentSelections(agentBinding, getSources(), originalTools, originalMcp, capabilityAgent,
            config.workflowToolLimit, agentGranted) : workflowBinding ? workflowSelections(workflowBinding) : desiredCapabilities.selections;
        // An owner-bound session binds only its own selections' MCP servers that a static (deployment) source serves to the
        // "user" context (never a cluster-only server or a published package's server), and the selected tools the manifest
        // lets its caller run (ASME-ATTACH). Its Workflow and agent-step bindings attach nothing, as before.
        const identityOwnSelections = identityRestricted && !agentBinding && !workflowBinding;
        const attached = isServiceSession || isTunerSession || (identityRestricted && !identityOwnSelections) || agentCeiling ? { tools: [], mcpServers: {}, mcpPackages: {}, unavailable: [], fingerprint: "" }
            : bindCapabilities(getSources(), capabilityOwner,
                identityOwnSelections ? identityMcpSelections(selections, getSources(), this.workerDefaults.mcpIdentityContexts, mcpServerCaller,
                    (sourceId, name) => capabilityToolDecision(name, getSources().find(source => source.id === sourceId)?.tools.get(name)).ok)
                    : selections,
                originalTools, originalMcp, capabilityAgent);
        if (agentBinding) {
            for (const [server, mcp] of Object.entries(attached.mcpServers)) {
                mcp.tools = agentBinding.tools.filter(grant => grant.mcpServerName === server && agentGranted?.has(grant.name)
                    && (!config.workflowToolLimit || workflowToolAliases(grant).some(name =>
                        config.workflowToolLimit!.includes(name) || config.workflowToolLimit!.includes(`custom:${name}`))))
                    .map(grant => grant.mcpToolName).filter((name): name is string => typeof name === "string");
            }
        }
        const captureToolAdmission = () => {
            const managed = this.sessions.get(sessionId);
            const checkHandle = () => {
                if (!managed || this.sessions.get(sessionId) !== managed) {
                    throw new WorkflowToolAuthorityError("The delegated tool session is no longer available.");
                }
            };
            checkHandle();
            const checkTurn = managed!.captureWorkflowToolAdmission();
            return () => { checkHandle(); checkTurn(); };
        };
        const attachedTools = attached.tools.map(tool => {
            const selected = desiredCapabilities.selections.find(sel => sel.tools.includes(tool.name)
                && getSources().find(src => src.id === sel.sourceId)?.tools.has(tool.name))!;
            const source = getSources().find(src => src.id === selected.sourceId)!;
            const revision = source.revision;
            const wrapped = { ...tool, handler: async (args: any, invocation: any) => {
                if (agentBinding) {
                    const checkOpen = captureToolAdmission();
                    workflowSnapshot = await retryWorkflowPackageCheck(tool.name, async () => {
                        checkOpen();
                        try { return await this.cachedWorkflowSnapshot(sessionId, agentBinding, undefined, true); }
                        finally { checkOpen(); }
                    });
                    checkOpen();
                    await this.checkAgentToolContract(sessionId, agentBinding, workflowSnapshot, tool.name, Boolean(spawnBinding));
                    checkOpen();
                    const active = bindCapabilities(getSources(), agentBinding.owner,
                        workflowAgentSelections(agentBinding, getSources(), originalTools, originalMcp,
                            capabilityAgent, config.workflowToolLimit, agentGranted),
                        originalTools, originalMcp, capabilityAgent);
                    const live = getSources().find(candidate => candidate.id === source.id)?.tools.get(tool.name);
                    if (!live || !active.tools.includes(live)) {
                        throw new Error("Package tool changed or access was revoked; refresh session capabilities");
                    }
                    if (typeof tool.handler !== "function") throw new Error("Package tool handler is unavailable");
                    return tool.handler(args, invocation);
                }
                const owner = await getOwner();
                const now = await readState();
                if (!now.selections.some(sel => sel.sourceId === source.id && sel.tools.includes(tool.name))) throw new Error("Package tool selection was removed");
                if (workflowBinding) {
                    try {
                        workflowSnapshot = await retryWorkflowPackageCheck(tool.name,
                            () => this.authorizeWorkflowTools(workflowSessionId, workflowBinding, tool.name));
                    } catch (error) {
                        emitSessionManagerTrace(sessionId, `workflow tool '${tool.name}' refused: ${normalizeError(error).message}`);
                        throw error;
                    }
                }
                const activeSelections = workflowBinding ? workflowSelections(workflowBinding) : now.selections;
                const active = bindCapabilities(getSources(), owner, activeSelections, originalTools, originalMcp, capabilityAgent);
                const live = getSources().find(src => src.id === source.id);
                const liveTool = live?.tools.get(tool.name);
                if (((!workflowBinding || live?.source !== "static") && live?.revision !== revision) || !liveTool
                    || !active.tools.includes(liveTool)) throw new Error("Package tool changed or access was revoked; refresh session capabilities");
                // Authorize the live export, but keep this turn's captured handler and its local state.
                const handler = tool.handler;
                if (typeof handler !== "function") throw new Error("Package tool handler is unavailable");
                return handler(args, invocation);
            } };
            Object.defineProperty(wrapped, ATTACHED_TOOL_PROVENANCE, {
                value: { source: source.source, originalTool: tool },
                enumerable: false,
            });
            return wrapped;
        });
        for (const [server, from] of Object.entries(attached.mcpPackages)) {
            mcpServerPackages.set(server, from);
            mcpCanonicalIds.delete(server);
        }
        Object.assign(effectiveMcpServers, attached.mcpServers);
        keepContextMcpServers();
        if (agentCeiling) {
            // Whatever path added a server (a Workflow pin, an attachment), a ceilinged agent keeps only its own.
            for (const server of Object.keys(effectiveMcpServers)) {
                if (!agentOwnMcpNames.has(server)) {
                    delete effectiveMcpServers[server];
                    admittedMcpTargets.delete(server);
                    admittedMcpDefinitions.delete(server);
                }
            }
        }
        let canReadWorkerDisk = sessionCanReadWorkerDisk({
            excludedTools: options?.workflowTools
                ? [...(config.excludedTools ?? []), ...options.workflowTools.excludedTools]
                : config.excludedTools,
            availableTools: options?.workflowTools
                ? options.workflowTools.tools.map((tool) => tool.namespacedName ?? tool.name)
                : workflowAgentToolAllowlist(config),
        });
        config.canReadWorkerDisk = canReadWorkerDisk;
        config.capabilityFingerprint = attached.fingerprint;
        config.capabilityServices = {
            search: async args => {
                const result = await capabilityCatalog.search(await getOwner(), sessionId, args);
                // The working folder's adopted repo agents and skills are not
                // in the catalog. Matching ones come first: they are this
                // session's own (session workspaces, section 4.6).
                const report = config.workspaceAdoption;
                const groups = report ? [
                    { origin: "loaded" as const, agents: report.loaded?.agents ?? [], skills: report.loaded?.skills ?? [] },
                    { origin: "repo" as const, agents: report.agents, skills: report.skills },
                    { origin: "personal" as const, agents: report.personal?.agents ?? [], skills: report.personal?.skills ?? [] },
                    { origin: "sandbox" as const, agents: report.sandbox?.agents ?? [], skills: report.sandbox?.skills ?? [] },
                ].filter((group) => group.agents.length > 0 || group.skills.length > 0) : [];
                if (groups.length === 0) return result;
                const descriptions = new Map((repoAdoption?.customAgents ?? []).map((agent) => [agent.name, agent.description]));
                const limit = Math.max(1, Math.min(30, Math.trunc(args?.limit ?? 8)));
                const hits = groups.flatMap((group) => workspaceCapabilityHits({
                    repo: report!.repo,
                    origin: group.origin,
                    agents: group.agents.map((name) => ({ name, description: descriptions.get(name) })),
                    skills: group.skills,
                }, args, limit)).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
                if (hits.length === 0) return result;
                return { ...result, capabilities: [...hits, ...result.capabilities].slice(0, limit), coverage: { ...result.coverage, workspace: "available" } };
            },
            // A session with a sandbox gets a copy of the folder there: load_skill never shows it this path.
            load: async (ref, kind) => capabilityCatalog.load(await getOwner(), sessionId, ref, kind, {
                includeSkillDir: canReadWorkerDisk || config.isManagedToolsSandbox === true,
            }),
            list: async () => {
                const state = await readState();
                const result = bindCapabilities(getSources(), await getOwner(), state.selections, originalTools, originalMcp, capabilityAgent);
                const listed = identityRestricted ? identityVisibleSelections(state.selections, getSources(), capabilityToolVisible) : state.selections;
                return { revision: state.revision, selections: listed, unavailable: result.unavailable,
                    ...(state.loads?.length ? { loaded: state.loads } : {}),
                    note: "Selections are for this durable session only. Original agent/base tools are unchanged." };
            },
            // Section 4.12: agents and skills loaded by path, saved with the session.
            saveWorkspaceLoad: async (change) => {
                if (isServiceSession || isTunerSession) throw new Error("Loading agents and skills is unavailable in this restricted session");
                if (!this.sessionCatalog?.saveSessionCapabilities) throw new Error("Durable capability storage is unavailable");
                for (let attempt = 0; attempt < 3; attempt += 1) {
                    const state = await readState();
                    const next = withWorkspaceLoad(state, change);
                    if (await this.sessionCatalog.saveSessionCapabilities(sessionId, state.revision, next)) return { loads: next.loads ?? [] };
                }
                throw new Error("Capability revision conflict; try again");
            },
            // Workflows on demand: enable_workflows saves the session's flag; the next turn declares the Workflow tools.
            enableWorkflows: async () => {
                if (isSystemWorkflowManager) {
                    throw new WorkflowStoreError(
                        SYSTEM_WORKFLOW_LOCKED,
                        `${SYSTEM_WORKFLOW_LOCKED}: Workflows cannot be turned on in this system manager session.`,
                    );
                }
                if (isServiceSession || isTunerSession) throw new Error("Workflows are unavailable in this restricted session");
                const saved = await this._saveWorkflowsOn(sessionId, readState);
                this.workflowContextPendingOn.delete(sessionId);
                return saved;
            },
            use: async args => {
                if (isServiceSession || isTunerSession) throw new Error("Package activation is unavailable in this restricted session");
                // ASME-ATTACH: in an owner-bound session (a child included) each named tool is decided first, by the manifest rule.
                const toolRefusal = identityRestricted ? identityUsePackageRefusal(args, getSources(), capabilityToolDecision) : null;
                if (toolRefusal) throw new Error(`${toolRefusal.code}: ${toolRefusal.message}`);
                if (catalogRow?.parentSessionId) throw new Error("Package activation is available only to the parent session"
                    + (config.workflowAgentChild ? "; in a Workflow step, activate the package in the session that starts the Workflow." : ""));
                if (!this.sessionCatalog?.saveSessionCapabilities) throw new Error("Durable capability storage is unavailable");
                validatePackageRequest(args);
                const owner = await getOwner();
                if (!owner) throw new Error("Session owner unavailable; cannot activate packages");
                const parsed = parseCapabilityRef(args.source_ref);
                if (parsed.k !== "source") throw new Error("use_package requires a source_ref from search_capabilities");
                if (identityRestricted && args.action !== "remove") {
                    const sources = getSources();
                    const refusedServer = (args.mcp_servers ?? []).find((server: string) =>
                        !identityMcpServerAdmitted(sources, parsed.s, server, this.workerDefaults.mcpIdentityContexts, mcpServerCaller));
                    if (refusedServer !== undefined) {
                        throw new Error(`IDENTITY_USER_AUTH_UNAVAILABLE: MCP server ${String(refusedServer).replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80)} `
                            + "is not served to owner-bound sessions by this deployment, or more than one source defines it. Nothing was done. "
                            + "Next: use a regular session for it "
                            + "(it uses the deployment's own credentials, not your sign-in).");
                    }
                }
                // Removal can clear a revoked or deleted source without restoring its visibility.
                const state = await readState();
                const sourceSnapshot = getSources();
                const next = nextCapabilityState(state, parsed.s, args);
                const stillPinnedBy = args.action === "remove" ? await this.workflowsPinningPackage(sessionId, parsed.s) : undefined;
                // An acknowledged retry succeeds even if the package changed
                // after the original CAS committed. A different request with
                // the stale ref must re-discover before it can bind code.
                if (next.state === state) return { changed: false, revision: state.revision,
                    ...(stillPinnedBy ? { stillPinnedBy } : {}) };
                if (args.action !== "remove") resolveCapabilitySource(sourceSnapshot, owner, args.source_ref);
                else if (!state.selections.some(sel => sel.sourceId === parsed.s)) throw new Error("Source is not selected in this session");
                if (args.action !== "remove") bindCapabilities(sourceSnapshot, owner, next.state.selections, originalTools, originalMcp, capabilityAgent, true);
                if (!await this.sessionCatalog.saveSessionCapabilities(sessionId, state.revision, next.state)) throw new Error("Capability revision conflict; list selections and retry");
                return { changed: next.changed, revision: next.state.revision,
                    ...(stillPinnedBy ? { stillPinnedBy } : {}),
                    ...(config.isManagedToolsSandbox === true && args.action !== "remove" ? { note: "This session has a sandbox, and not every tool or "
                        + "MCP server of a package works there. If something is missing, the instructions of your next turn name it." } : {}) };
            },
        };
        // ── ToolsSandbox routing table ────────────────────────
        // Resolve the stored sandbox binding BEFORE registering tools or starting
        // local MCP servers. `{ kind: "null" }` takes the exact existing direct
        // fast path with zero acquire indirection, zero proxy, zero journal, and
        // zero extra binding queries on hot paths. Non-null bindings with
        // missing wiring or missing provider always fail closed.
        let managedRoutingTable: ToolsSandboxRoutingTable | null = null;
        let managedTrustedControlObjects: Set<any> = new Set();
        let managedControlBlockedNames: Set<string> = new Set();
        let managedRuntimeBuiltInNames: readonly string[] = [];
        let managedSandboxCatalog: ToolsSandboxCatalog | null = null;
        let managedSandboxWorkspace: ToolsSandboxWorkspace | null | undefined;
        /** What the agent is told: the folders that its pod has. A start of the pod takes `managedSandboxWorkspace`. */
        let podWorkspace: ToolsSandboxWorkspace | null | undefined;
        let managedBindingView: ToolsSandboxSessionBindingView | null = null;
        /** Runs beside the rest of the open. */
        let sandboxFolderSource: Promise<AdoptionSource | null> | null = null;
        let sandboxDefaults: import("./types.js").WorkspaceDefaultsRecord | null = null;
        let managedLifetimeId: string | null = null;
        let managedOpenListedProfiles: ToolsSandboxOpenListedProfiles | null = null;
        let managedDefinitions: ToolsSandboxTurnDefinitions | undefined;
        // FU-17: an agent state that limits its tools offers this session only those (the state's own session also keeps
        // complete_workflow_node, how it finishes the state).
        const workflowToolAllowlist = workflowAgentToolAllowlist(config);
        {
            if (deferredSandboxKindError) {
                throw deferredSandboxKindError;
            }
            const resolvedKind = resolvedSessionSandboxKind ?? "null";
            const preloadedBinding = preloadedSessionSandboxBinding;

            if (resolvedKind !== "null") {
                // Creation refuses this pair (client.ts); a stored one never opens.
                if (identityRestricted) throw ownerBoundSandboxRefusal();
                if (!this.toolsSandboxRuntime || !this.toolsSandboxDispatcher) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Managed session "${sessionId}" (${resolvedKind}) cannot open because no ToolsSandbox runtime is wired on this worker.`,
                    });
                }
                const storedBinding = preloadedBinding
                    ?? await this.toolsSandboxRuntime.authority.requireSessionSandboxBinding(sessionId);
                if (!storedBinding.sandboxId) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `Managed session "${sessionId}" has no sandboxId in its stored binding.`,
                    });
                }
                const sandboxRow = await this.toolsSandboxRuntime.authority.getToolsSandbox(storedBinding.sandboxId);
                if (!sandboxRow) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: `ToolsSandbox "${storedBinding.sandboxId}" referenced by session "${sessionId}" is missing.`,
                    });
                }
                if (!this.toolsSandboxRuntime.providers.get(sandboxRow.providerId)) {
                    throw new ToolsSandboxProviderError({
                        code: "PROVIDER_UNAVAILABLE",
                        retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.PROVIDER_UNAVAILABLE,
                        message: `ToolsSandbox provider "${sandboxRow.providerId}" required by session "${sessionId}" is not registered on this worker.`,
                    });
                }
                managedLifetimeId = storedBinding.lifetimeId;
                managedBindingView = sandboxBindingView(storedBinding, sandboxRow);
                // Nobody awaits it before the rest of the open is done, so it must not reject.
                sandboxFolderSource = scanFolderOfSandboxProvider(workspaceAttach, sandboxRow).catch((error: any) => {
                    console.warn(`[SessionManager] The folder of sandbox provider "${sandboxRow.providerId}" was not read for ${sessionId}: ${error?.message ?? error}`);
                    return null;
                });
                // Whoever opens the session has asked for its default folders (session-folders.ts). Nobody asks again here.
                sandboxDefaults = config.resolvedWorkspaceDefaults !== undefined
                    ? config.resolvedWorkspaceDefaults
                    : (config.workspaceDefaults ?? config.workspaceAttach?.capturedDefaults ?? null);
                managedSandboxWorkspace = await this._foldersOfSandbox(sessionId, managedBindingView, sandboxRow, config.workspace ?? null, sandboxDefaults, config.workspaceHomeAway);
                podWorkspace = managedSandboxWorkspace && await this._foldersOfRunningPod(sandboxRow, managedSandboxWorkspace);
                if (workspaceAttach && podWorkspace) leaveOutFoldersOfWorker(workspaceAttach, podWorkspace);
                // Fail closed on any managed session open whose workspace was NOT prepared with the
                // strict O_NOFOLLOW confined reader (e.g. untagged attach after a failed row read or cold capture).
                // Before the CLI is asked anything: a refused open starts no CLI session.
                if (workspaceAttach) {
                    const strictPrepared = workspaceAttach.strictNoFollow === true
                        && (!workspaceAttach.repo || workspaceAttach.repo.strictNoFollow === true)
                        && (!workspaceAttach.home || (
                            workspaceAttach.home.strictNoFollow === true
                            && (!workspaceAttach.home.repo || workspaceAttach.home.repo.strictNoFollow === true)
                        ));
                    if (!strictPrepared) {
                        throw new ToolsSandboxProviderError({
                            code: "WORKSPACE_UNAVAILABLE",
                            retryable: true,
                            message: "Managed ToolsSandbox session workspace was not prepared with strict symlink-confined adoption; refusing to open session.",
                        });
                    }
                }
                managedRuntimeBuiltInNames = await this._listWorkerCliBuiltInNames(
                    client,
                    sdkVersion,
                    sdkModelName || effectiveSdkModel || "",
                );
                let selectedToolFamily = selectToolsSandboxToolFamily(managedRuntimeBuiltInNames);
                // Only a listed `edit` can turn into `apply_patch` in the session.
                if (selectedToolFamily === "standard" && managedRuntimeBuiltInNames.includes("edit")) {
                    const sessionBuiltInNames = await this._listSessionBuiltInNames(
                        client,
                        sdkVersion,
                        JSON.stringify([sdkVersion, effectiveSdkModel ?? "", resolvedProviderConfig.providerId ?? ""]),
                        sdkModelConfig,
                    );
                    if (sessionBuiltInNames) {
                        selectedToolFamily = selectToolsSandboxToolFamily(sessionBuiltInNames);
                        managedRuntimeBuiltInNames = [...new Set([...managedRuntimeBuiltInNames, ...sessionBuiltInNames])];
                    }
                }
                const sandboxRuntime = this.toolsSandboxRuntime;
                const readCapabilities = async (binding: ToolsSandboxSessionBindingView): Promise<ToolsSandboxSessionOpenCapabilities> =>
                    await sandboxRuntime.resolveSessionOpenCapabilities?.(sessionId, binding, { toolFamily: selectedToolFamily })
                        ?? { capabilities: { tools: [], mcpServers: [], supportsScripts: false } };
                let openCaps = await readCapabilities(managedBindingView);
                // A profile can permit only the edit tool of the other family. The session gets that one: it must be able to edit.
                const otherToolFamily: ToolsSandboxToolFamily = selectedToolFamily === "codex" ? "standard" : "codex";
                // A stopped sandbox starts with the revision that is opened here, so its old tool list is no limit any more.
                const takesNewRevision = (caps: ToolsSandboxSessionOpenCapabilities) =>
                    Boolean(caps.profileSnapshot && caps.profileRevision && caps.profileRevision !== managedBindingView!.profileRevision);
                const startedWith = (takesNewRevision(openCaps) ? openCaps : managedBindingView).profileSnapshot?.tools;
                const permits = (family: ToolsSandboxToolFamily) => !startedWith || startedWith.includes(EDIT_TOOL_OF_FAMILY[family]);
                const offersEditTool = (caps: ToolsSandboxExecutorCapabilities, family: ToolsSandboxToolFamily) =>
                    permits(family) && caps.builtInTools?.some((tool) => tool.name === EDIT_TOOL_OF_FAMILY[family]) === true;
                if (!offersEditTool(openCaps.capabilities, selectedToolFamily)
                    && permits(otherToolFamily) && openCaps.capabilities.tools.includes(EDIT_TOOL_OF_FAMILY[otherToolFamily])) {
                    const modelToolFamily = selectedToolFamily;
                    if (!offersEditTool(openCaps.capabilities, otherToolFamily)) {
                        selectedToolFamily = otherToolFamily;
                        const otherCaps = await readCapabilities(managedBindingView);
                        if (offersEditTool(otherCaps.capabilities, otherToolFamily)) openCaps = otherCaps;
                        else selectedToolFamily = modelToolFamily;
                    }
                    if (offersEditTool(openCaps.capabilities, otherToolFamily)) {
                        console.warn(`[SessionManager] The sandbox profile "${managedBindingView.profileId}" of ${sessionId} permits `
                            + `"${EDIT_TOOL_OF_FAMILY[otherToolFamily]}" and not "${EDIT_TOOL_OF_FAMILY[modelToolFamily]}", the edit tool of its model. `
                            + "The session uses what the profile permits. List both in the profile.");
                    }
                }
                managedOpenListedProfiles = openCaps.listedProfiles ?? null;
                if (takesNewRevision(openCaps)) {
                    managedBindingView = { ...managedBindingView, profileRevision: openCaps.profileRevision, profileSnapshot: openCaps.profileSnapshot };
                }

                const staticUserCandidates = userTools.filter((t: any) => !SYSTEM_TOOL_NAMES.has(t.name));
                const rawCandidateTools = [
                    ...staticUserCandidates,
                    ...attachedTools,
                ];
                // Only exact verified static deployment tool objects (never package/attached impostors
                // or name-colliding user tools) may hold sandboxTrustedControl.
                const systemPlatformControlNames = new Set<string>([
                    ...SYSTEM_TOOL_NAMES,
                    ...ARTIFACT_TRUSTED_CONTROL_TOOL_NAMES,
                    MANAGED_SANDBOX_READ_OUTPUT_TOOL,
                    MANAGED_SANDBOX_CANCEL_CALL_TOOL,
                    ...TOOLS_SANDBOX_TOOL_NAMES,
                    ...unlessService(systemTools).map((t: any) => t.name),
                    ...unlessService(subAgentTools).map((t: any) => t.name),
                    ...unlessService(factTools).map((t: any) => t.name),
                    ...unlessService(inspectTools).map((t: any) => t.name),
                    ...unlessService(graphTools).map((t: any) => t.name),
                    ...unlessService(providerTools).map((t: any) => t.name),
                    ...unlessService(featureTools).map((t: any) => t.name),
                    ...unlessService(motdTools).map((t: any) => t.name),
                    ...unlessService(toolsSandboxTools).map((t: any) => t.name),
                    ...unlessService(decideTools).map((t: any) => t.name),
                ]);
                // Keep exact platform artifact tool objects registered in toolRegistry by object identity (===)
                // so Dedicated and Shared sessions keep real write_artifact/read_artifact/list_artifacts while any
                // foreign/spoofed object with those names is still dropped.
                const trustedPlatformRegistryObjects = staticUserCandidates.filter((t: any) => {
                    const name = typeof t?.name === "string" ? t.name : "";
                    return Boolean(
                        name
                        && (ARTIFACT_TRUSTED_CONTROL_TOOL_NAMES as readonly string[]).includes(name)
                        && !this.packageToolNames.has(name)
                        && this.toolRegistry.get(name) === t,
                    );
                });
                managedTrustedControlObjects = new Set([
                    ...trustedPlatformRegistryObjects,
                    ...[...this._resolveTrustedControlToolObjectsForManaged(staticUserCandidates, attachedTools)]
                        .filter((t: any) => !systemPlatformControlNames.has(String(t?.name ?? ""))),
                ]);
                const staticTrustedControl = new Set<string>(
                    [...managedTrustedControlObjects].map((t: any) => String(t.name)),
                );
                const systemControlNames = new Set<string>([
                    ...systemPlatformControlNames,
                    ...staticTrustedControl,
                ]);
                managedControlBlockedNames = systemControlNames;
                const workerCandidateNames = new Set<string>(rawCandidateTools.map((t: any) => String(t.name)));
                const registeredCandidates: RegisteredToolCandidate[] = [
                    ...rawCandidateTools.map((t: any) => ({
                        name: String(t.name),
                        source: this.packageToolNames.has(String(t.name)) ? "package" as const : "registered" as const,
                        parameters: t.parameters,
                        sandboxExecutionClass: t.sandboxExecutionClass,
                    })),
                    // The agent also lists tools that this worker does not have. The sandbox can have them. A package
                    // tool that this session may not use any more must not come back under its name.
                    ...[...new Set(config.toolNames ?? [])]
                        .filter((name) => !workerCandidateNames.has(name) && !this.packageToolNames.has(name))
                        .map((name) => ({ name, source: "sandbox" as const })),
                ].filter((candidate) => !managedControlBlockedNames.has(candidate.name));

                const openMcpServers = { ...effectiveMcpServers };
                const routeWith = (binding: ToolsSandboxSessionBindingView, executorCapabilities: ToolsSandboxExecutorCapabilities) => buildToolsSandboxRoutingTable({
                    binding,
                    workerBuiltInNames: managedRuntimeBuiltInNames,
                    registeredTools: registeredCandidates,
                    systemToolNames: systemControlNames,
                    mcpServers: openMcpServers,
                    grants: {
                        allowedTools: null,
                        excludedTools: config.excludedTools ? new Set(config.excludedTools) : null,
                        sandboxToolLimit: workflowToolAllowlist ? new Set(workflowToolAllowlist) : null,
                    },
                    reservedToolNames: [...ManagedSession.systemToolDefs(), ...ManagedSession.subAgentToolDefs()]
                        .map((tool: any) => String(tool.name)).concat(DECIDE_TOOL_NAME),
                    executorCapabilities,
                });
                const openTable = routeWith(managedBindingView, openCaps.capabilities);
                managedRoutingTable = openTable;
                const openBinding = managedBindingView;
                const inputOf = (table: ToolsSandboxRoutingTable, name: string) =>
                    canonicalizeJsonRfc8785(table.managedCatalogTools.find((tool) => tool.name === name)?.inputSchema ?? null);
                const routeForRunning = async (running: ToolsSandboxBinding): Promise<ToolsSandboxRoutingTable> => {
                    const current = await sandboxRuntime.authority.getToolsSandbox(running.sandboxId);
                    const binding = { ...openBinding, allocationId: running.allocationId, profileId: running.profileId,
                        profileRevision: running.profileRevision, profileSnapshot: current?.profileSnapshot ?? openBinding.profileSnapshot ?? null };
                    return routeWith(binding, (await readCapabilities(binding)).capabilities);
                };
                const catalogFor = (revision: string, table: ToolsSandboxRoutingTable): ToolsSandboxCatalog => ({
                    ref: buildToolsSandboxCatalogRef(sandboxRow.profileId, revision, sdkVersion),
                    digest: table.catalogDigest,
                    tools: table.managedCatalogTools,
                });
                let runningNow: { readonly start: string; readonly definitions: ToolsSandboxRunningDefinitions } | undefined;
                managedDefinitions = {
                    profileRevision: openCaps.profileRevision ?? openBinding.profileRevision ?? null,
                    digest: (openCaps.profileSnapshot ?? openBinding.profileSnapshot)?.builtInFamiliesDigest ?? null,
                    of: async (running) => {
                        const start = JSON.stringify([running.allocationId, running.profileRevision]);
                        if (runningNow?.start === start) return runningNow.definitions;
                        const table = await routeForRunning(running);
                        const definitions: ToolsSandboxRunningDefinitions = {
                            catalog: catalogFor(running.profileRevision, table),
                            effectiveGrantsHash: hashEffectiveGrants(table.fingerprint),
                            classOf: (toolName) => {
                                const route = table.routeFor(toolName);
                                if ((route.route !== "managed_read" && route.route !== "managed_write") || inputOf(table, toolName) !== inputOf(openTable, toolName)) {
                                    throw new ToolsSandboxError({
                                        code: "CATALOG_MISMATCH",
                                        retryable: false,
                                        message: `The sandbox started with another image, and the tool "${toolName}" is gone or takes other input there. `
                                            + "This call did not run. The next turn uses the definitions of the new image.",
                                    });
                                }
                                return route.executionClass;
                            },
                        };
                        runningNow = { start, definitions };
                        return definitions;
                    },
                };
                managedSandboxCatalog = catalogFor(sandboxRow.profileRevision, managedRoutingTable);

                // For a managed session, NEVER pass any MCP server to the Copilot CLI
                // on the worker (no stdio or remote MCP processes spawned on the worker).
                // Admitted MCP tools are exposed exclusively as dispatcher-proxied managed tools.
                for (const serverName of Object.keys(effectiveMcpServers)) {
                    delete effectiveMcpServers[serverName];
                }
            }
        }

        /** Where this session's files are that only its sandbox has. Null: this host has them all, or the provider hands over none. */
        const sandboxFiles = (() => {
            const provider = managedBindingView && this.toolsSandboxRuntime?.providers.get(managedBindingView.providerId!);
            if (!provider?.files || !managedBindingView || !managedRoutingTable || !managedSandboxCatalog || !this.toolsSandboxDispatcher) return null;
            const { files } = provider, { sandboxId, profileId } = managedBindingView, dispatcher = this.toolsSandboxDispatcher, catalog = managedSandboxCatalog, definitions = managedDefinitions;
            // Of this opening: the session can have moved since the one before.
            const home = attachedHome(workspaceAttach)?.path, lifetimeId = managedLifetimeId!, workspace = managedSandboxWorkspace ?? null;
            const folderOf = (one: { root: string; rootPath?: string; path: string }, name: string, mountedAs: string) => {
                const at = path.resolve(one.path), start = workspace?.workingDirectory, below = start?.folder === mountedAs && start.relativePath ? `/${start.relativePath}` : "";
                const top = below && at.endsWith(below) ? at.slice(0, -below.length) : at;
                return {
                    name, mountedAs, path: at, inSandbox: one.path !== home && files.workspaceRoots?.includes(one.root) === true,
                    ...(one.rootPath ? { clone: { root: one.root, rootPath: one.rootPath, path: top } } : {}),
                };
            };
            return new SandboxSessionFiles({
                sessionId, lifetimeId, sandboxId: sandboxId!, sandboxOs: managedRoutingTable.sandboxOs, profileId: profileId!, workspace,
                provider: { listProfiles: () => provider.listProfiles(), files }, authority: this.toolsSandboxRuntime!.authority,
                folders: workspaceAttach ? [
                    folderOf(workspaceAttach, "working", workspaceAttach.workingFolderName ?? workspace?.workingDirectory?.folder ?? (workspaceAttach.homeIsWorkingFolder ? "home" : "work")),
                    ...(workspaceAttach.extras ?? []).map((extra) => folderOf(extra, extra.name, extra.name)),
                ] : [],
                start: ({ signal, workflowStep = options?.workflowAgentTools?.nodeExecutionId }) => dispatcher.startSandbox({
                    sessionId, expected: { lifetimeId, sandboxId: sandboxId! }, role: "agent", catalog, workspace,
                    ...(definitions ? { definitions } : {}), ...(workflowStep ? { workflowStep: { nodeExecutionId: workflowStep } } : {}), ...(signal ? { signal } : {}),
                }),
            });
        })();

        const wrapManagedTool = (tool: any): any => {
            if (!managedRoutingTable || !managedSandboxCatalog || !this.toolsSandboxDispatcher) return tool;
            const route = managedRoutingTable.routeFor(tool.name);
            if (route.route !== "managed_read" && route.route !== "managed_write") return tool;
            const dispatcher = this.toolsSandboxDispatcher;
            const catalog = managedSandboxCatalog;
            const definitions = managedDefinitions;
            const workspace = managedSandboxWorkspace;
            const grantsHash = hashEffectiveGrants(managedRoutingTable.fingerprint);
            const fallbackEpoch = Number.isInteger(transcriptEpoch) && transcriptEpoch >= 0 ? transcriptEpoch : 0;
            const fallbackTurn = Number.isInteger(turnIndex) && (turnIndex as number) >= 0 ? (turnIndex as number) : 0;
            return {
                ...tool,
                handler: async (args: unknown, invocation: any) => {
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla ManagedToolDispatch
                    const rawSourceCallId = typeof invocation?.toolCallId === "string" && invocation.toolCallId.length > 0
                        ? invocation.toolCallId
                        : "";
                    const epoch = Number.isInteger(invocation?.transcriptEpoch) && invocation.transcriptEpoch >= 0
                        ? invocation.transcriptEpoch
                        : fallbackEpoch;
                    const tIdx = Number.isInteger(invocation?.turnIndex) && invocation.turnIndex >= 0
                        ? invocation.turnIndex
                        : fallbackTurn;
                    const derived = deriveInjectiveAgentCallId({
                        transcriptEpoch: epoch,
                        turnIndex: tIdx,
                        sourceCallId: rawSourceCallId,
                        taskKey: typeof invocation?.nativeTaskName === "string" ? invocation.nativeTaskName : null,
                        ...(typeof invocation?.modelRun === "string" ? { modelRun: invocation.modelRun } : {}),
                    });
                    const res = await dispatcher.invoke({
                        sessionId,
                        role: "agent",
                        callId: derived.callId,
                        turnId: typeof invocation?.turnName === "string" ? invocation.turnName : derived.turnId,
                        ...(typeof invocation?.turnAttempt === "string" ? { turnAttempt: invocation.turnAttempt } : {}),
                        sourceCallId: derived.sourceCallId,
                        name: String(tool.name),
                        arguments: args,
                        executionClass: route.executionClass,
                        ...(definitions ? { definitions } : {}),
                        ...(invocation?.nativeTaskName === READ_ONLY_NATIVE_TASK ? { readOnlyCaller: true } : {}),
                        catalog,
                        workspace: this.sessionManagedContexts.get(sessionId)?.workspace ?? workspace,
                        effectiveGrantsHash: grantsHash,
                        ...(invocation?.checksumOnlyArguments === true ? { checksumOnlyArguments: true } : {}),
                        ...(typeof invocation?.workflowStep === "string" ? { workflowStep: { nodeExecutionId: invocation.workflowStep } } : {}),
                        signal: invocation?.turnSignal,
                    });
                    return formatManagedToolResultForModel(res);
                },
            };
        };

        // Only expose user/attached tools that were actually admitted as registered
        // or system tools — NEVER expose a refused registered/package tool that collided with
        // an admitted built-in (otherwise the model sees the package tool's schema while the
        // sandbox runs the built-in).
        const admittedManagedRegistered = managedRoutingTable
            ? new Map(managedRoutingTable.admittedManagedRegisteredTools.map((t) => [t.name, t] as const))
            : null;
        // The model reads the definition of the code that runs: that of the sandbox, if the sandbox has the tool itself.
        const withSandboxDefinition = (tool: any): any => {
            const admitted = admittedManagedRegistered!.get(String(tool.name));
            return admitted?.description === undefined ? tool
                : { ...tool, description: admitted.description, parameters: admitted.inputSchema };
        };
        const routedUserAndAttached = managedRoutingTable
            ? [
                ...userTools.filter((t: any) => !SYSTEM_TOOL_NAMES.has(t.name)),
                ...attachedTools,
            ]
                .filter((t: any) => {
                    const name = String(t?.name ?? "");
                    // Never let a user or attached tool shadow ANY managed control, sandbox
                    // helper, owner/admin/ack, or platform tool by name. Only exact verified static
                    // trusted-control tool objects survive by identity; all other managed candidates
                    // must be explicitly admitted as managed registered tools (wrapped for sandbox).
                    if (managedControlBlockedNames.has(name)) {
                        return managedTrustedControlObjects.has(t);
                    }
                    return admittedManagedRegistered!.has(name);
                })
                .map((t: any) => managedControlBlockedNames.has(String(t.name)) ? t : withSandboxDefinition(t))
                .concat([...admittedManagedRegistered!.values()]
                    .filter((t) => t.source === "sandbox")
                    .map((t) => markSandboxTool(withSandboxDefinition({ name: t.name, handler: createManagedBuiltInOverrideHandler(t.name) }))))
                .map(wrapManagedTool)
            : [
                ...userTools.filter((t: any) => !SYSTEM_TOOL_NAMES.has(t.name)),
                ...attachedTools,
            ];

        // They take the "builtin:<name>" row of the CLI tool they stand for, so an identity sees the same shell and file tools here.
        const managedBuiltInOverrideTools = managedRoutingTable
            ? declareBuiltinToolIdentities(managedRoutingTable.admittedManagedBuiltIns
                .filter((desc) => !routedUserAndAttached.some((t: any) => t.name === desc.name))
                .map(declaredBuiltInTool)
                .map((desc) => wrapManagedTool({
                    name: desc.name,
                    description: desc.description ?? `Managed sandbox ${desc.name} tool`,
                    parameters: desc.inputSchema ?? desc.parameters ?? EMPTY_MANAGED_TOOL_SCHEMA,
                    handler: createManagedBuiltInOverrideHandler(desc.name),
                })))
            : [];

        // A sandbox names a method "<server>-<method>". Exactly one declared method must have that name; otherwise it has no row.
        const sandboxMcpOrigin = (serverName: string, name: string) => {
            const server = canonicalMcpServerId(serverName) ?? "";
            const [, asked] = mcpToolNames(serverName, name);
            const methods = mcpDeclaredToolNames(server).filter((method) => mcpToolNames(serverName, sandboxMcpToolName(serverName, method))[1] === asked);
            return { server, tool: methods.length === 1 ? methods[0]! : "" };
        };
        const managedProxiedMcpTools = managedRoutingTable
            ? managedRoutingTable.admittedManagedMcpTools
                .filter((desc) => !routedUserAndAttached.some((t: any) => t.name === desc.name)
                    && !managedBuiltInOverrideTools.some((t: any) => t.name === desc.name))
                .map((desc) => markMcpToolOrigin(wrapManagedTool({
                    name: desc.name,
                    description: desc.description ?? `Managed sandbox MCP tool ${desc.name}`,
                    parameters: desc.inputSchema ?? desc.parameters ?? EMPTY_MANAGED_TOOL_SCHEMA,
                    handler: async () => "",
                }), sandboxMcpOrigin(desc.serverName, desc.name)))
            : [];

        // Managed-session-only trusted control tools for paging bounded output
        // and cancelling active sandbox calls via dispatcher.readOutput / cancelCall.
        // Never declared on Worker ({ kind: "null" }) sessions.
        const managedSandboxControlTools: Tool<any>[] = (managedRoutingTable && managedSandboxCatalog && this.toolsSandboxDispatcher && !isServiceSession)
            ? (() => {
                const dispatcher = this.toolsSandboxDispatcher!;
                const catalog = managedSandboxCatalog!;
                const workspace = managedSandboxWorkspace;
                return declareBuiltinToolIdentities([
                    {
                        name: MANAGED_SANDBOX_READ_OUTPUT_TOOL,
                        description: "Read one page of the full output of a prior tool call, by its outputHandle. The page is plain text; its last line starts with [sandbox] and gives nextOffset and endReached.",
                        parameters: {
                            type: "object",
                            properties: {
                                handle: { type: "string", description: "Channel-scoped outputHandle returned by the managed tool." },
                                offset: { type: "integer", minimum: 0, description: "Byte offset to start reading from (default 0). For the next page, pass nextOffset." },
                                limit: { type: "integer", minimum: 4, maximum: 16384, description: "Max bytes to read (default 16384)." },
                            },
                            required: ["handle"],
                        },
                        handler: async (args: { handle: string; offset?: number; limit?: number }, invocation: any) => {
                            const offset = typeof args?.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0
                                ? args.offset
                                : 0;
                            const limit = typeof args?.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
                                ? Math.max(4, Math.min(args.limit, 16384))
                                : 16384;
                            // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Asks
                            return await readManagedOutputPage((from, count) => dispatcher.readOutput({
                                sessionId,
                                role: "agent",
                                handle: String(args.handle),
                                offset: from,
                                limit: count,
                                catalog,
                                workspace,
                                signal: invocation?.turnSignal,
                            }), offset, limit);
                        },
                    },
                    {
                        name: MANAGED_SANDBOX_CANCEL_CALL_TOOL,
                        description: "Cancel a running managed sandbox tool call and confirm its job tree exited before releasing checkout writer leases.",
                        parameters: {
                            type: "object",
                            properties: {
                                callId: { type: "string", description: "The managed callId to cancel." },
                            },
                            required: ["callId"],
                        },
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Cancels
                        handler: async (args: { callId: string }, invocation: any) => {
                            const outcome = await dispatcher.cancelCall({
                                sessionId,
                                role: "agent",
                                callId: String(args.callId),
                                catalog,
                                workspace,
                                signal: invocation?.turnSignal,
                            });
                            return JSON.stringify(outcome);
                        },
                    },
                ]);
            })()
            : [];

        const persistentSessionTools = [
            ...routedUserAndAttached,
            ...managedBuiltInOverrideTools,
            ...managedProxiedMcpTools,
            ...managedSandboxControlTools,
            ...unlessService(factTools),
            ...unlessService(inspectTools),
            ...unlessService(graphTools),
            ...unlessService(providerTools),
            ...unlessService(featureTools),
            ...unlessService(motdTools),
            ...unlessService(toolsSandboxTools),
            ...unlessService(decideTools),
        ];
        // ManagedSession.systemToolDefs declares provider stubs for sessions
        // whose handlers are registered per turn. Replace those stubs with the
        // catalog-backed tools, while retaining every other system tool group.
        const systemDeclarations = replaceRuntimeToolDeclarations(systemTools, providerTools).map((tool: any) => (
            managedRoutingTable && tool.name === "set_session_workspace" ? { ...tool, description: SET_SESSION_WORKSPACE_IN_SANDBOX_DESCRIPTION } : tool));
        // A config-level grant is honored only on SDK 2; SDK 1 admits native
        // tasks from the bound agent alone, as before the flag.
        const effectiveNativeTaskTools = boundAgentCopy?.nativeTaskTools
            ?? (sdkVersion === "v2" ? (config as any).nativeTaskTools : undefined);
        const allTools = assertUniqueRuntimeTools([
            ...persistentSessionTools.filter((t: any) => !SYSTEM_TOOL_NAMES.has(t.name)),
            ...unlessService(systemDeclarations),
            ...unlessService(subAgentTools),
            ...unlessService(factTools),
            ...unlessService(inspectTools),
            ...unlessService(graphTools),
            ...unlessService(featureTools),
            ...unlessService(motdTools),
            ...unlessService(toolsSandboxTools),
            ...unlessService(decideTools),
        ].filter(tool => !options?.workflowTools || !isWorkflowControlTool(tool.name)));
        // Never add registry tools outside the parent's admitted set (docs/developer/native-task-tools.md):
        // exposure:"explicit" applies only to parent-admitted tools that opt in explicitly.
        const computedSubagentOnlyTools = new Set<string>(config.subagentOnlyTools ?? []);
        for (const tool of allTools) {
            if ((tool as any).exposure === "explicit") {
                computedSubagentOnlyTools.add(tool.name);
            }
        }
        config.tools = persistentSessionTools;
        const nativeTaskAccess = nativeEnabled && effectiveNativeTaskTools
            ? new NativeTaskAccess(effectiveNativeTaskTools, allTools,
                new Set([...systemTools, ...subAgentTools, ...factTools, ...inspectTools, ...graphTools, ...providerTools, ...featureTools, ...motdTools,
                    ...toolsSandboxTools, ...decideTools].map(t => t.name).concat(DECIDE_TOOL_NAME)),
                effectiveMcpServers)
            : undefined;
        config.nativeTaskAccess = nativeTaskAccess;

        // The catalog row was already read for this turn's feature policy.
        // Use that same owner to prepare the V2 index and load_skill catalog;
        // the prompt callback must not repeat an inspect/role database lookup.
        const v2Owner = catalogRow?.isSystem || (nativeOwner?.provider === SYSTEM_USER_PRINCIPAL.provider
            && nativeOwner?.subject === SYSTEM_USER_PRINCIPAL.subject) ? null : nativeOwner;
        // The Workflow skills are listed only where Workflows are on in the session (the coordinator's on-demand rule); load_skill
        // and search_capabilities find them either way.
        const v2Inventory = config.baseAgentPolicy?.version === "v2"
            ? ownedAndStaticCapabilityInventory(getSources(), v2Owner, { includeUnlisted: workflowContext === "on" }) : undefined;
        config.baseV2CapabilityIndex = v2Inventory ? this._baseV2CapabilityIndexSection(v2Inventory) : undefined;

        // Build system message: worker base + client override. Section 4.11:
        // a session with folders is told they are durable; the person's own
        // instructions, when their folder is an extra folder (the CLI reads
        // instruction files only from its working folder), follow PilotSwarm's
        // base and come before the repo's.
        const isManagedSession = Boolean(managedRoutingTable);
        // d4m6: One authoritative managed predicate kept in sync on config for ManagedSession.
        config.isManagedToolsSandbox = isManagedSession;
        // A managed session's file and shell tools run in its sandbox, where this worker's skill folders do not exist.
        if (isManagedSession) {
            canReadWorkerDisk = false;
            config.canReadWorkerDisk = false;
        }
        // A clone on the disk of the sandbox has its own skills, agents and instructions. Those of this host never take their place.
        const workingRepo = workspaceAttach?.repo && workspaceAttach.adopt && sandboxFiles
            ? await repoScanOfTurn(sandboxFiles, { folder: workspaceAttach.path, host: workspaceAttach.repo, adopt: workspaceAttach.adopt, person: managedBindingView!.ownerId! })
            : workspaceAttach?.repo;
        const workingManagedInstructions = isManagedSession && workspaceAttach?.adopt?.instructions === true
            ? (workingRepo?.instructionText ?? [])
            : [];
        const personalInstructionTexts = workspaceAttach?.home?.adopt?.instructions
            ? (workspaceAttach.home.repo?.instructionText ?? [])
            : (isManagedSession && workspaceAttach?.homeIsWorkingFolder ? workingManagedInstructions : []);
        const personalInstructionPath = workspaceAttach?.home?.path
            ?? (isManagedSession && workspaceAttach?.homeIsWorkingFolder ? workspaceAttach.path : undefined);
        const droppedInstructions: Array<{ kind: "instruction"; file: string; reason: string }> = [];
        const recordDroppedInstructions = (dropped: AdoptedInstructionEntry[], reason: string) => {
            for (const entry of dropped) {
                droppedInstructions.push({ kind: "instruction", file: entry.file, reason });
            }
            console.warn(`[SessionManager] Dropped ${dropped.length} adopted instruction file(s) for ${sessionId}: ${reason}`);
        };
        const baseWithPersonal = withPersonalInstructions(withDurableFoldersNote(keepAdoptedRepoInstructions(
            this._buildSystemMessage(sessionId, config, sessionOwnerKey, boundAgentCopy ?? null),
            !isManagedSession && workspaceAttach?.adopt?.instructions === true,
        ), Boolean(workspaceAttach)), personalInstructionTexts, personalInstructionPath, isManagedSession ? recordDroppedInstructions : undefined);
        const systemMessageWithRepo = isManagedSession && !workspaceAttach?.homeIsWorkingFolder && workingManagedInstructions.length > 0
            ? withManagedRepoInstructions(baseWithPersonal, workingManagedInstructions, workspaceAttach?.path, recordDroppedInstructions)
            : baseWithPersonal;
        const managedProfile = isManagedSession && !options?.workflowTools
            ? managedBindingView?.profileSnapshot ?? resolveUnpinnedManagedProfile(managedBindingView, managedOpenListedProfiles)
            : null;
        const managedProfileInstructions = managedProfile?.agentInstructions ?? null;
        const managedMissingToolsHint = managedRoutingTable && !options?.workflowTools
            ? formatManagedMissingToolsHint({
                tools: managedRoutingTable.missingAgentTools,
                mcpServers: managedRoutingTable.missingMcpServers,
            })
            : null;
        const inSandboxWritableFolder = !isManagedSession && workspaceAttach?.sandboxWritable === true;

        // Handler changes use updateConfig; declaration, MCP and authored prompt
        // changes need a fresh CLI handle at this turn boundary. Do not include
        // per-turn runtime context or newly allocated handler function identity.
        // IDENT-MANIFEST: a tool whose current row does not admit the session's caller is not offered (a deployment tool
        // without a declaration admits nobody). Every call is still decided again on the current row (hooks and handler
        // guards), so a stale offer or a direct call is refused too.
        const identityHiddenTools = [
            ...allTools.filter((tool: any) => {
                const binding = toolIdentityBinding(tool, sessionToolBinding);
                return !evaluateToolIdentity({ binding, callerIdentityId: mcpCallerIdentityId, tool: tool.name,
                    undeclared: binding === null && !isBuiltinToolDefinition(tool) }).ok;
            }).map((tool: any) => tool.name),
            ...COPILOT_CLI_BUILTIN_TOOL_NAMES.filter(name =>
                !evaluateToolIdentity({ binding: cliBuiltinIdentityBinding(name), callerIdentityId: mcpCallerIdentityId, tool: name }).ok),
        ];
        // A child of a system session can be non-system yet retain the system
        // principal; use the same filtered owner as the V2 index and catalog.
        // The Workflow skill directories only where Workflows are on in the session (cliSkillDirectories).
        const sdkSkillDirectories = cliSkillDirectories(config.baseAgentPolicy?.version === "v2"
            ? this.workerDefaults.getBaseV2SkillDirectories?.(v2Owner) ?? []
            : this.workerDefaults.skillDirectories ?? [], workflowContext);
        const workflowSkillDirectories = sdkSkillDirectories.filter(isWorkflowSkillDirectory);
        // Session workspaces (section 4.6): the repo agents and skills the
        // provider's adopt allows, filtered for this session. Agents need
        // native tasks; they run as native task children.
        const pilotswarmToolNames = new Set<string>([...allTools.map((t: any) => t.name), ...NATIVE_SYNCHRONOUS_TOOLS]);
        // PilotSwarm registers the built-in tools of a sandbox, but they are tools of the CLI: a repo agent may list them.
        const sandboxBuiltInTools = managedRoutingTable ? new Set(managedRoutingTable.admittedManagedBuiltIns.map((tool) => tool.name)) : undefined;
        for (const name of sandboxBuiltInTools ?? []) pilotswarmToolNames.delete(name);
        // Section 4.12: agents and skills this session loaded by path, read
        // again this turn from its attached folders. They win every clash.
        const resolvedLoads = workspaceAttach && desiredCapabilities.loads?.length
            ? await resolveWorkspaceLoads(desiredCapabilities.loads, attachedFoldersOf(workspaceAttach),
                isManagedSession ? { strictNoFollow: true, windowsCaseCheck: managedRoutingTable?.sandboxOs === "windows", ...loadsFromSandbox(sandboxFiles) } : undefined)
            : { skipped: [], skillCatalog: [] as Array<{ name: string; description: string; prompt: string }> };
        const loadedSkillDirs = new Map((("source" in resolvedLoads ? resolvedLoads.source?.skillFolders : undefined) ?? []).map((entry) => [entry.name, entry.path]));
        // An attached folder has the same path in the sandbox; Windows puts it on drive C.
        const pathInSandbox = (workerPath: string) => managedRoutingTable?.sandboxOs === "windows"
            ? `C:${workerPath.replace(/\//g, "\\")}`
            : workerPath;
        const loadedSkillCatalog = resolvedLoads.skillCatalog.map((skill) => {
            const dir = loadedSkillDirs.get(skill.name);
            if (!dir) return skill;
            return isManagedSession ? { ...skill, workspacePath: pathInSandbox(dir) } : { ...skill, dir };
        });
        // Sources, winner first on a name clash: loaded files, the working
        // folder (the repo, or the person's own folder when that is the
        // working folder), then the person's folder as an extra folder (4.11),
        // then the folder of the session's sandbox provider in that home.
        // No await without a sandbox: this session must not give way to another open here.
        const fromSandboxFolder = sandboxFolderSource ? await sandboxFolderSource : null;
        const adoptionSources: AdoptionSource[] = workspaceAttach ? [
            ...("source" in resolvedLoads && resolvedLoads.source ? [resolvedLoads.source] : []),
            {
                kind: workspaceAttach.homeIsWorkingFolder ? "personal" : "repo",
                scan: workingRepo, adopt: workspaceAttach.adopt, attachPath: workspaceAttach.path,
            },
            ...(workspaceAttach.home ? [{
                kind: "personal" as const, scan: workspaceAttach.home.repo, adopt: workspaceAttach.home.adopt, attachPath: workspaceAttach.home.path,
            }] : []),
            // Not when the sandbox runs without the home (leaveOutFoldersOfWorker).
            ...(fromSandboxFolder && attachedHome(workspaceAttach) ? [fromSandboxFolder] : []),
        ] : [];
        const repoAdoption = workspaceAttach ? resolveWorkspaceAdoption({
            sources: adoptionSources,
            nativeTasks: nativeEnabled,
            sessionModel: effectiveSdkModel,
            pilotswarmToolNames,
            ...(sandboxBuiltInTools ? { sandboxBuiltInTools } : {}),
            reservedAgentNames: new Set<string>([
                ...NATIVE_TASK_NAMES,
                ...NATIVE_BUILTIN_AGENTS,
                ...(this.workerDefaults.customAgents ?? []).map((agent) => agent.name),
            ]),
        }) : null;
        if (repoAdoption && resolvedLoads.skipped.length > 0) repoAdoption.report.skipped.push(...resolvedLoads.skipped);
        if (repoAdoption && droppedInstructions.length > 0) repoAdoption.report.skipped.push(...droppedInstructions);
        config.workspaceAdoption = repoAdoption?.report;
        const repoAgentAccess = repoAdoption && repoAdoption.customAgents.length > 0
            ? new RepoAgentAccess(new Set(repoAdoption.customAgents.map((agent) => agent.name)), pilotswarmToolNames)
            : undefined;
        // For managed sessions, resolve the trusted skill catalog up front so adopted repo skills
        // that collide (exact or case-insensitive) with any catalog skill are excluded from BOTH the CLI
        // snapshot skillsDir and load_skill({ name }) — a sandbox-writable folder never shadows a trusted skill.
        const prefetchedManagedSkillCatalog = isManagedSession
            ? await this._skillCatalogForSession(sessionId, v2Owner)
            : null;
        const trustedCatalogSkillNamesLower = new Set<string>(
            (prefetchedManagedSkillCatalog ?? []).map((entry) => entry.name.toLowerCase()),
        );
        const loadedSkillNamesLower = new Set<string>(
            resolvedLoads.skillCatalog.map((entry) => entry.name.toLowerCase()),
        );
        const leaveOutSkill = (skill: { name: string; kind: AdoptionSourceKind }, reason: string): [] => {
            repoAdoption?.report.skipped.push({ kind: "skill", file: `.github/skills/${skill.name}`, name: skill.name, reason, ...(skill.kind === "repo" ? {} : { source: skill.kind }) });
            return [];
        };
        const nonShadowingManagedSkills = isManagedSession
            ? (repoAdoption?.skills ?? []).filter((skill) => {
                const md = skill.files?.find((file) => file.relPath === "SKILL.md");
                const parsed = md ? parseSkillFile(skill.name, md.content) : null;
                const effectiveName = parsed?.ok ? parsed.name : skill.name;
                const collidesCatalog = trustedCatalogSkillNamesLower.has(skill.name.toLowerCase())
                    || trustedCatalogSkillNamesLower.has(effectiveName.toLowerCase());
                // A file that a person loaded wins over the catalog: load_skill gives it from the loads.
                if (collidesCatalog && skill.kind !== "loaded") leaveOutSkill(skill, "name collides with a catalog skill");
                return !collidesCatalog;
            })
            : [];

        // For managed sessions, NEVER hand the worker CLI any skill or instruction
        // directory inside a sandbox-writable pinned folder (not even via symlinks). Materialize
        // regular-file snapshots (read via per-component O_NOFOLLOW) into a worker-private mode-0700
        // directory per session and lifetime. Worker sessions keep main's exact path behavior.
        let adoptedSkillDirectories: string[];
        if (isManagedSession) {
            const snapshot = materializeManagedAdoptionSnapshot(
                os.tmpdir(),
                sessionId,
                managedLifetimeId || "default",
                {
                    instructions: [
                        ...personalInstructionTexts,
                        ...(!workspaceAttach?.homeIsWorkingFolder ? workingManagedInstructions : []),
                    ],
                    skills: nonShadowingManagedSkills,
                },
                this.managedAdoptionWorkerTag,
            );
            if (snapshot.rootDir) this.managedAdoptionSnapshotSessions.add(sessionId);
            adoptedSkillDirectories = snapshot.skillsDir ? [snapshot.skillsDir] : [];
        } else {
            adoptedSkillDirectories = repoAdoption?.linkSkills && repoAdoption.skills.length > 0
                ? [linkSkillFolders(path.join(os.tmpdir(), "pilotswarm-skills", sessionId), repoAdoption.skills)]
                : repoAdoption?.skillDirectories ?? [];
        }
        const sessionSkillDirectories = [...sdkSkillDirectories, ...adoptedSkillDirectories];
        // Keep loaded-by-path skills strictly separate from adopted repo skills.
        // Adopted repo skills live in adoptedSkillCatalog (searched ONLY after loaded-by-path and catalog).
        const offeredSkills = new Map<string, AdoptionSourceKind>(resolvedLoads.skillCatalog.map((skill) => [skill.name, "loaded"]));
        const managedAdoptedSkillCatalog = isManagedSession
            ? nonShadowingManagedSkills.flatMap((skill) => {
                if (loadedSkillNamesLower.has(skill.name.toLowerCase())) return [];
                const md = skill.files?.find((file) => file.relPath === "SKILL.md");
                if (!md) return [];
                const parsed = parseSkillFile(skill.name, md.content);
                if (!parsed.ok) return leaveOutSkill(skill, parsed.reason);
                if (loadedSkillNamesLower.has(parsed.name.toLowerCase()) || offeredSkills.has(parsed.name)) return leaveOutSkill(skill, `another skill has the name "${parsed.name}"`);
                if (parsed.name.startsWith("cap1.")) return leaveOutSkill(skill, "load_skill cannot find a name that starts with cap1.");
                offeredSkills.set(parsed.name, skill.kind);
                const hasFiles = skill.files!.some((file) => !SKILL_METADATA_FILES.has(file.relPath));
                return [{
                    name: parsed.name, description: parsed.description, prompt: parsed.body,
                    ...(hasFiles ? { workspacePath: pathInSandbox(skill.path) } : {}),
                }];
            })
            : [];
        // On the Worker, the CLI's `skill` tool lists these skills. A sandboxed session has no such tool, so its prompt does.
        const managedFolderSkills = [...(isManagedSession ? loadedSkillCatalog : []), ...managedAdoptedSkillCatalog];
        const managedSkillsIndex = managedFolderSkills.length > 0 ? `${FOLDER_SKILLS_INDEX_HEAD}\n\n${skillsIndexLines(managedFolderSkills)}` : null;
        const managedInstructionHash = isManagedSession
            ? createHash("sha256").update(JSON.stringify([
                ...personalInstructionTexts,
                ...(!workspaceAttach?.homeIsWorkingFolder ? workingManagedInstructions : []),
                ...(managedProfileInstructions ? [managedProfileInstructions] : []),
                ...(managedMissingToolsHint ? [managedMissingToolsHint] : []),
                ...(managedSkillsIndex ? [managedSkillsIndex] : []),
            ])).digest("hex")
            : undefined;
        const v2InventoryFingerprint = v2Inventory ? capabilityHash(v2Inventory) : undefined;
        // FU-17: an agent state that limits its tools offers this session only those (the state's own session also keeps
        // complete_workflow_node, how it finishes the state).
        // An owner-bound session is offered what a regular session in the same context is offered, minus the identity deny
        // list (identityToolPolicy): its PilotSwarm tools, and the CLI shell, file, web_fetch and sql tools its identity sees
        // (no identity-only shell exclusion). The rest of the CLI built-ins follow the identity's session policy (native
        // sub-agents, skills by name) and are not offered here.
        const pilotswarmDeclaredNames = new Set(allTools.map((tool: any) => tool?.name)
            .filter((name: any) => typeof name === "string" && !identityHiddenTools.includes(name)));
        const identityShellTools = identityRestricted
            ? COPILOT_CLI_BUILTIN_TOOL_NAMES.filter(name => (isShellTool(name)
                || ((name === "web_fetch" || name === "sql") && identityToolRoute(name, identityContext, identityFlags, mcpCallerIdentityId) === "run"))
                && (!workflowToolAllowlist || workflowToolAllowlist.includes(name))
                && evaluateToolIdentity({ binding: cliBuiltinIdentityBinding(name), callerIdentityId: mcpCallerIdentityId, tool: name }).ok)
            : [];
        const sessionToolAllowlist = identityRestricted
            ? [...identityToolPolicy((workflowToolAllowlist ?? [...pilotswarmDeclaredNames]).filter(name =>
                pilotswarmDeclaredNames.has(name.startsWith("custom:") ? name.slice("custom:".length) : name)), identityContext, identityFlags,
                mcpCallerIdentityId),
            ...identityShellTools,
            ...identityMcpToolAllowlist(Object.keys(effectiveMcpServers), workflowToolAllowlist)]
            : workflowToolAllowlist;
        // An agent's tool ceiling cuts what the session would otherwise be offered; it never adds a tool.
        const agentToolAllowlist = agentCeiling
            ? agentCeilingToolAllowlist(agentCeiling, sessionToolAllowlist, Object.keys(effectiveMcpServers), workflowToolAllowlist)
            : sessionToolAllowlist;
        // The handlers the turn registers are cut to the same list (ManagedSession, every turn, warm or new).
        config.agentToolCeilingAllowlist = agentCeiling ? [...agentToolAllowlist!] : undefined;
        const nativeLimit = nativeWorkflowToolLimit(config.workflowToolLimit);

        // Compute native customAgents before excludedTools/availableTools so managed
        // sessions enforce native-task grant intersection and exclude `task`
        // whenever no native task has admitted sandbox tools.
        const rawCustomAgents = nativeEnabled
            ? (repoAdoption?.customAgents.length
                ? [...nativeSubagentDefinitions(effectiveSdkModel, nativeTaskAccess, nativeLimit), ...limitNativeAgents(repoAdoption.customAgents, nativeLimit)]
                : nativeSubagentDefinitions(effectiveSdkModel, nativeTaskAccess, nativeLimit))
            : [];
        const managedFilteredAgents = managedRoutingTable && managedBindingView
            ? filterManagedCustomAgents(rawCustomAgents, managedBindingView, managedRoutingTable)
            : null;
        const effectiveCustomAgents = managedFilteredAgents
            ? managedFilteredAgents.admitted.map((agent) => {
                const offered = (agent.tools ?? []).filter((name) => !config.excludedTools?.includes(`custom:${name}`));
                const background = formatManagedBackgroundCommandHint(offered, { supportsBackground: managedProfile?.supportsBackground, noFolders: !managedSandboxWorkspace, subAgent: true });
                return background ? { ...agent, prompt: `${agent.prompt}\n\n${background}` } : agent;
            })
            : rawCustomAgents;
        const managedNativeTasksAdmitted = managedFilteredAgents ? managedFilteredAgents.admitted.length > 0 : nativeEnabled;
        config.sandboxNativeTasks = managedFilteredAgents?.admittedToolsByAgent;
        if (nativeTaskAccess) nativeTaskAccess.sandboxTools = managedFilteredAgents?.admittedToolsByAgent;

        const workflowMcpFilters = config.workflowInsideWorkflow === true
            ? workflowDefinitionMcpToolFilters(Object.keys(effectiveMcpServers))
            : [];
        const excludedTools = managedRoutingTable
            ? composeManagedCliExcludedTools({
                nativeEnabled,
                configExcludedTools: [...(config.excludedTools ?? []), ...identityHiddenTools],
                routingTable: managedRoutingTable,
                managedNativeTasksAdmitted,
                managedRuntimeBuiltInNames,
                workflowDefinitionMcpFilters: workflowMcpFilters,
            })
            : [...new Set([
                ...(nativeEnabled ? NATIVE_EXCLUDED_TOOLS : ["task", ...UNADOPTED_RUNTIME_TOOLS]),
                ...identityHiddenTools,
                ...(config.excludedTools ?? []),
                // A1 for every registry (review SF-2): inside a Workflow, no MCP server's spawn_workflow or update_workflow.
                ...workflowMcpFilters,
            ])];

        // Explicit CLI allowlist on managed sessions
        // using `custom:<name>` for every SDK-declared tool (built-in overrides, system tools,
        // registered managed tools, proxied MCP tools). Using `custom:<name>` admits ONLY our
        // sandbox-routed SDK declarations and blocks ALL native CLI built-ins — including
        // Copilot CLI alias partners like `rg` when `grep` is admitted — on both SDK v1 and v2.
        // A ceiling can name an MCP tool as server/tool. The routing table and these filters must understand the same names.
        const sandboxMcpNames = new Map(managedRoutingTable?.admittedManagedMcpTools
            .map((tool) => [tool.name, mcpToolNames(tool.serverName, tool.name)] as const));
        const namesOfTool = (name: string): readonly string[] => sandboxMcpNames.get(name) ?? [name];
        const effectiveAvailableTools: string[] | undefined = (() => {
            if (!managedRoutingTable) return agentToolAllowlist ?? undefined;
            const managedCliAllowlist = [...new Set([
                ...(managedNativeTasksAdmitted ? ["task"] : []),
                ...allTools.map((t: any) => `custom:${String(t.name)}`),
            ])];
            if (!agentToolAllowlist) return managedCliAllowlist;
            const agentSet = new Set(agentToolAllowlist);
            return managedCliAllowlist.filter((entry) => entry.startsWith("custom:")
                ? listNamesTool(agentSet, namesOfTool(entry.slice("custom:".length))) : agentSet.has(entry));
        })();

        const bindingFingerprint = bindingFingerprintDigest(buildBindingFingerprintInput({
            capabilityFingerprint: config.capabilityFingerprint,
            baseAgentPolicy: config.baseAgentPolicy?.fingerprint,
            v2InventoryFingerprint,
            sdkSkillDirectories,
            boundAgentName: config.boundAgentName,
            boundAgentSource: config.boundAgentSource,
            boundAgentCopy,
            mcpServers: effectiveMcpServers,
            // A package that left and came back ended this session's connections: the next turn opens new ones.
            mcpServicePeriods: Object.keys(effectiveMcpServers).flatMap(name => {
                const id = canonicalMcpServerId(name);
                return id?.startsWith("pkg:") ? [`${id}#${mcpPeriodOf(id)}`] : [];
            }).sort(),
            excludedTools,
            tools: allTools.map(toolDeclarationForFingerprint),
            sdkVersion,
            ...(sdkVersion === "v2" && userGithubToken
                ? { sessionTokenHash: createHash("sha256").update(userGithubToken).digest("hex") }
                : {}),
            ...(effectiveAvailableTools !== undefined ? { availableTools: effectiveAvailableTools } : {}),
            ...(workflowSkillDirectories.length ? { workflowSkillDirectories } : {}),
            ...(workspaceAttach ? { workspace: {
                path: workspaceAttach.path,
                adopt: workspaceAttach.adopt ?? null,
                ...(inSandboxWritableFolder ? { sandboxWritable: true } : {}),
                ...(repoAdoption?.hash ? { repoAgentHash: repoAdoption.hash } : {}),
            } } : {}),
            ...(managedRoutingTable ? { toolsSandboxRouting: managedRoutingTable.fingerprint } : {}),
            ...(managedInstructionHash ? { managedInstructionHash } : {}),
        }));
        const bindingChanged = this.sessionBindingFingerprints.has(sessionId)
            && this.sessionBindingFingerprints.get(sessionId) !== bindingFingerprint;
        // The CLI's copy: an owner-bound session's server with a credential target gets the relay's socket and a single-use ticket, never a
        // token. Its relay is opened right before each create or resume (withLiveRelays): discarding a warm session
        // below (rebind, epoch start, runtime loss, turn-0 reset) closes this session's relays, so a socket opened here
        // could already be gone. Until then the copy holds no such server (fail closed).
        const meRelay = identityRestricted && mcpRelay ? mcpRelay : null;
        const cliMcpServers = meRelay
            ? Object.fromEntries(Object.entries(effectiveMcpServers).filter(([name]) => admittedMcpTargets.has(name) && admittedMcpTargets.get(name) === undefined))
            : effectiveMcpServers;
        const withLiveRelays = async () => {
            let servers: Record<string, any>;
            if (!meRelay) servers = { ...cliMcpServers };
            else {
                // A server keeps its admission only if the worker's catalog still gives it the same credential target and
                // definition and still lists the session's exact identity. Otherwise it is omitted: a relayed server never starts
                // as a plain one.
                const admitted: Record<string, any> = {};
                const targets = new Map<string, string>();
                for (const [name, cfg] of Object.entries(effectiveMcpServers)) {
                    if (!admittedMcpTargets.has(name)) continue;
                    const target = admittedMcpTargets.get(name);
                    const current = this.workerDefaults.mcpCredentialTargets?.get(name);
                    if (current !== target || catalogMcpDefinition(name) !== admittedMcpDefinitions.get(name)
                        || !mcpServed(name)) {
                        console.warn(`[SessionManager] MCP server "${name}" changed in the worker's catalog before its relay opened; omitted.`);
                        continue;
                    }
                    admitted[name] = cfg;
                    // An HTTP server's credential goes through the dispatch gate; a STDIO server's through the relay.
                    if (target !== undefined && (cfg as { type?: unknown }).type !== "http") targets.set(name, target);
                }
                servers = await identityMcpRelayServers(admitted, sessionId, targets, meRelay);
            }
            const definitions = servers;
            servers = await this._dispatchMcpServers(sessionId, servers, canonicalMcpServerId, mcpPeriodOf);
            // A native task's MCP servers, built from the trusted side only: the server's canonical id and its published
            // worker binding, intersected with the servers that dispatched for the parent (only their presence and offered
            // methods are read, never their launch or endpoint) and the task's exact methods. Each HTTP server gets its own
            // gate endpoint limited to those methods. Native tasks get no STDIO MCP (containment until native STDIO admission
            // is supported): a STDIO server is omitted, as is anything that does not dispatch.
            if (nativeTaskAccess && Array.isArray(sessionConfig.customAgents)) {
                for (const agent of sessionConfig.customAgents as Array<{ name: string; mcpServers?: Record<string, any> }>) {
                    if (!(NATIVE_TASK_NAMES as readonly string[]).includes(agent.name)) continue;
                    const selection = nativeTaskAccess.mcpServers[agent.name as NativeTaskName];
                    const narrowed = nativeLimit ? nativeLimit.filterMcp(selection) : selection;
                    assertNativeMcpSelection(Object.fromEntries(Object.entries(narrowed).map(([name, pick]) => [name, { tools: pick.tools }])));
                    const native: Record<string, any> = {};
                    for (const [name, pick] of Object.entries(narrowed)) {
                        const parentEntry = servers[name];
                        const canonicalId = canonicalMcpServerId(name);
                        if (!parentEntry) continue;
                        const own = canonicalId?.startsWith("pkg:") ? { attached: mcpTransportBindingOf(definitions[name] ?? {}), period: mcpPeriodOf(canonicalId) } : {};
                        const published = canonicalId ? mcpServingBinding({ canonicalId, ...own }) : null;
                        if (!canonicalId || !published) continue;
                        if (published.binding.transport !== "http") continue;
                        const parentMethods = Array.isArray(parentEntry.tools) ? parentEntry.tools as string[] : [];
                        const methods = pick.tools.filter((tool: string) => parentMethods.includes(tool));
                        if (methods.length === 0) continue;
                        try {
                            const { url } = await this._mcpGate().open({ sessionId, server: name, canonicalId, methods, ...own });
                            native[name] = { type: "http", url, tools: methods, ...(typeof parentEntry.timeout === "number" ? { timeout: parentEntry.timeout } : {}) };
                        } catch (error) {
                            console.warn(`[SessionManager] MCP server "${name}" not offered to native task ${agent.name}: ${normalizeError(error).message}`);
                        }
                    }
                    // One whose package left while the others were opened is omitted, as one that does not open is.
                    for (const [name, cfg] of Object.entries(native)) if (!this.describeMcpLaunch(cfg)) delete native[name];
                    assertNativeMcpEntries(native, (cfg) => this.describeMcpLaunch(cfg));
                    if (Object.keys(native).length) agent.mcpServers = native;
                    else delete agent.mcpServers;
                    // The task's MCP tool names follow its entries: a "<server>/<method>" outside them is neither offered
                    // nor allowed (otherwise the CLI would offer the parent's connection to that server).
                    const keeps = (tool: string) => !tool.includes("/") || (native[tool.split("/")[0]!]?.tools ?? []).includes(tool.split("/").slice(1).join("/"));
                    const agentTools = (agent as { tools?: unknown }).tools;
                    if (Array.isArray(agentTools)) (agent as { tools?: string[] }).tools = (agentTools as string[]).filter(keeps);
                }
            }
            if (Object.keys(servers).length > 0) sessionConfig.mcpServers = servers;
            else delete sessionConfig.mcpServers;
        };
        const createSession = async () => { await withLiveRelays(); return this._createCopilotSession(client, sessionConfig); };
        const resumeSession = async () => { await withLiveRelays(); return this._resumeCopilotSession(client, sessionId, sessionConfig, sdkVersion); };

        const subagentOnlySet = computedSubagentOnlyTools.size > 0 ? computedSubagentOnlyTools : undefined;
        // An owner-bound session declares no cluster, managed or workload identity wording; user-delegated tools name the signed-in user.
        // IDENT-MANIFEST: a hidden tool is not declared either (the CLI's availableTools does not cut SDK tools, FU-17).
        const identityHiddenSet = new Set(identityHiddenTools);
        const rawSessionTools = pinToolsNeverDefer((() => {
            const visibleTools = allTools.filter((tool: any) => !identityHiddenSet.has(tool?.name));
            const declared = nativeEnabled
                ? guardNativeExternalTools(workflowLimitedSdkTools(visibleTools, agentToolAllowlist, namesOfTool), sessionId, nativeTaskAccess)
                : workflowLimitedSdkTools(visibleTools, agentToolAllowlist, namesOfTool);
            return identityRestricted ? identitySessionToolDeclarations(declared as any[]) : declared;
        })());
        const preparedSessionTools = managedRoutingTable
            ? prepareManagedToolsForSdkVersion(rawSessionTools, sdkVersion, managedRoutingTable, {
                subagentOnlyTools: subagentOnlySet,
            })
            : prepareToolsForSdkVersion(rawSessionTools, sdkVersion, {
                subagentOnlyTools: subagentOnlySet,
            });
        const effectiveWorkingDirectory = workspaceAttach?.path ?? config.workingDirectory
            ?? (config.workspaceCleared ? process.cwd() : undefined);
        // Where a sandbox starts when it can write only a part of its working folder, and what the agent is told about that.
        let managedStartFolder: string | undefined;
        let managedFoldersHint: string | null = null;

        if (managedRoutingTable && managedSandboxCatalog && managedBindingView && managedLifetimeId && this.toolsSandboxDispatcher && this.toolsSandboxRuntime) {
            this.sessionManagedContexts.set(sessionId, {
                binding: managedBindingView,
                routingTable: managedRoutingTable,
                catalog: managedSandboxCatalog,
                ...(managedDefinitions ? { definitions: managedDefinitions } : {}),
                workspace: managedSandboxWorkspace,
                tools: new Map(allTools.map((tool: any) => [String(tool.name), tool])),
                sessionTools: sessionToolBinding ? { bound: (name) => sessionToolBinding.bound(name) } : null,
            });
            const dispatcher = this.toolsSandboxDispatcher;
            const catalog = managedSandboxCatalog;
            const workspace = managedSandboxWorkspace;
            // Build worker-side artifact roots and checkout mappings strictly from the
            // folder set of the sandbox's pod (podWorkspace.folders), matching each
            // folder by its exact sandbox name so:
            //   - Shared sessions reach their sandbox checkout (never restricted to home/shared);
            //   - Writes into home or other non-checkout folders take ZERO checkout reservation;
            //   - Writes into ANY pinned writable checkout (not only primary) reserve that checkout;
            //   - Read-only pinned folders refuse writes via resolveCheckoutWriterPlan.
            const attachPathByName = new Map<string, string>();
            const attachMountRootByName = new Map<string, string>();
            const attachWorkName = workspaceAttach?.workingFolderName
                ?? workspace?.workingDirectory?.folder
                ?? (workspaceAttach?.homeIsWorkingFolder ? "home" : "work");
            if (workspaceAttach?.path) {
                attachPathByName.set(attachWorkName, workspaceAttach.path);
                if (workspaceAttach.rootPath) attachMountRootByName.set(attachWorkName, workspaceAttach.rootPath);
            }
            for (const extra of workspaceAttach?.extras ?? []) {
                if (extra?.name && extra?.path) {
                    attachPathByName.set(extra.name, extra.path);
                    if (extra.rootPath) attachMountRootByName.set(extra.name, extra.rootPath);
                }
            }
            // Only a folder that the sandbox mounts too is a root of the file tools: never the CLI's own folder on the Worker.
            const folderRoots: Record<string, string> = {};
            const folderMountRoots: Record<string, string> = {};
            const authorizedRoots: string[] = [];
            const mountRoots: Record<string, string> = {};
            const checkoutEntries: Array<{ absPath: string; checkoutRef: string | null }> = [];
            if (podWorkspace && podWorkspace.folders.length > 0) {
                for (const folder of podWorkspace.folders) {
                    const localPath = attachPathByName.get(folder.name);
                    if (!localPath) continue;
                    folderRoots[folder.name] = localPath;
                    const mountRoot = attachMountRootByName.get(folder.name);
                    if (mountRoot) {
                        folderMountRoots[folder.name] = mountRoot;
                        mountRoots[localPath] = mountRoot;
                    }
                    if (!authorizedRoots.includes(localPath)) authorizedRoots.push(localPath);
                    const abs = path.resolve(localPath);
                    let canonical = abs;
                    try { canonical = fs.realpathSync(abs); } catch {}
                    checkoutEntries.push({
                        absPath: canonical,
                        checkoutRef: !folder.readOnly ? folder.checkoutRef : null,
                    });
                }
            }
            managedFoldersHint = workspace ? formatManagedFoldersHint(podWorkspace!.folders, folderRoots, {
                skills: attachedHome(workspaceAttach)?.adopt?.skills === true,
                agents: nativeEnabled && attachedHome(workspaceAttach)?.adopt?.agents === true,
            }) : SANDBOX_NO_FOLDERS_NOTE;
            const start = workspace?.folders.find((folder) => folder.name === workspace.workingDirectory?.folder);
            if (start?.writableSubfolder && folderRoots[start.name] && folderRoots[start.name] === effectiveWorkingDirectory) {
                managedStartFolder = path.join(folderRoots[start.name], start.writableSubfolder);
            }
            // Longest prefix first so nested roots match the most specific pinned folder.
            checkoutEntries.sort((a, b) => b.absPath.length - a.absPath.length);
            // On Windows ToolsSandbox sessions, refuse nested or case-colliding workspace
            // folders once at session open/attach (per-call check remains as defense in depth).
            if (managedRoutingTable.sandboxOs === "windows") {
                const allWindowsRoots = [
                    ...authorizedRoots,
                    ...attachedFoldersOf(workspaceAttach).map((f) => f.path),
                ];
                const overlap = findOverlappingWorkerRoots(allWindowsRoots);
                if (overlap) {
                    this.sessionManagedContexts.delete(sessionId);
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Windows ToolsSandbox session cannot attach nested or case-colliding workspace folders ("${overlap[0]}" and "${overlap[1]}"); configure disjoint workspace folders.`,
                    });
                }
            }
            /**
             * Runs the steps of another tool with the shell tool of the session or of one of its native tasks. Null when the caller
             * does not have it after all its limits.
             */
            const stepsWithShell = (invocation: any, description: string): ((command: string) => Promise<string>) | null => {
                const shellName = managedRoutingTable!.sandboxOs === "windows" ? "powershell" : "bash";
                const hasShell = invocation.nativeTaskName === undefined
                    ? expectedManagedToolNames!.has(shellName)
                    : managedFilteredAgents?.admittedToolsByAgent.get(invocation.nativeTaskName)?.has(shellName) === true;
                const shell = hasShell ? managedBuiltInOverrideTools.find((tool: any) => tool.name === shellName) : undefined;
                if (!shell) return null;
                const properties = (shell.parameters as any)?.properties ?? {};
                let calls = 0;
                // A name that is too long or unusual becomes a checksum: here, so that the mark of a step comes after it.
                const longest = `${invocation.toolCallId}${SKILL_FILES_CALL}999`;
                const callName = encodeToolsSandboxSourceCallId(longest) === longest ? invocation.toolCallId : encodeToolsSandboxSourceCallId(longest);
                return async (command) => {
                    const result = await shell.handler({
                        command,
                        ...(properties.description ? { description } : {}),
                        ...(properties.initial_wait ? { initial_wait: 60 } : {}),
                    }, { ...invocation, toolCallId: `${callName}${SKILL_FILES_CALL}${calls++}`, checksumOnlyArguments: true });
                    return typeof result === "string" ? result : String(result?.textResultForLlm ?? "");
                };
            };
            config.toolsSandboxManaged = {
                sessionId,
                bindingKind: managedBindingView.kind as "dedicated" | "shared",
                sandboxId: managedBindingView.sandboxId!,
                lifetimeId: managedLifetimeId,
                sandboxOs: managedRoutingTable.sandboxOs,
                transcriptEpoch: Number.isInteger(transcriptEpoch) && transcriptEpoch >= 0 ? transcriptEpoch : 0,
                routingFingerprint: managedRoutingTable.fingerprint,
                catalog,
                workspace,
                copySkillFiles: async (skill, invocation) => {
                    const os = managedRoutingTable!.sandboxOs;
                    try {
                        const copied = await copySkillFilesToSandbox({
                            skillName: skill.name,
                            dir: skill.dir,
                            os,
                            callKey: JSON.stringify([sessionId, invocation.turnIndex ?? null, invocation.toolCallId ?? null]),
                            run: stepsWithShell(invocation, "Copy the files of a skill into the sandbox"),
                        });
                        return copied === null ? null : formatSandboxSkillNote(copied);
                    } catch (error) {
                        if (invocation.turnSignal?.aborted) throw error;
                        return formatSandboxSkillNote({ problem: normalizeError(error).message });
                    }
                },
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Waits, StartModel
                reconcileBeforeTurn: (signal, giveUp, turnId) => {
                    dispatcher.forgetRestartNote(sessionId);
                    return dispatcher.reconcileOutstandingCalls({
                        sessionId,
                        role: "agent",
                        catalog,
                        workspace,
                        admittedToolNames: new Set([
                            ...managedRoutingTable!.admittedManagedBuiltIns.map((t) => t.name),
                            ...managedRoutingTable!.admittedManagedRegisteredTools.map((t) => t.name),
                            ...managedRoutingTable!.admittedManagedMcpTools.map((t) => t.name),
                        ]),
                        signal,
                        ...(giveUp ? { giveUp } : {}),
                        ...(turnId !== undefined ? { turnId } : {}),
                    });
                },
                ...(managedBindingView.kind === "dedicated" && this.sessionCatalog?.listToolsSandboxBackgroundCommands ? {
                    checkNewFolders: async (next) => {
                        // A command can have ended since the pod was last asked.
                        await dispatcher.reconcileRunningJobs({ sessionId, role: "agent", catalog, workspace, signal: AbortSignal.timeout(5_000) })
                            .catch(() => undefined);
                        const running = await this.sessionCatalog!.listToolsSandboxBackgroundCommands!(sessionId);
                        if (running.length === 0) return { running, restarts: true };
                        const runtime = this.toolsSandboxRuntime!;
                        const folders = await runtime.describeWorkspace?.(sessionId, managedBindingView!, next, sandboxDefaults).catch(() => undefined);
                        const pod = await runtime.authority.getToolsSandbox(managedBindingView!.sandboxId!);
                        const revision = folders === undefined ? undefined : sandboxFoldersRevision(folders);
                        return revision !== undefined && (revision === pod?.workspaceRevision || onlyOptionalFoldersDiffer(pod?.workspaceRevision, revision))
                            ? { running: [], restarts: false } : { running, restarts: true };
                    },
                } : {}),
                ...(this.toolsSandboxRuntime?.journal?.listCallsOfTurns && managedLifetimeId ? {
                    callsOfTurns: (turnIds, toolName) => this.toolsSandboxRuntime!.journal.listCallsOfTurns!({
                        sandboxId: managedBindingView!.sandboxId!, lifetimeId: managedLifetimeId, turnIds,
                        ...(toolName !== undefined ? { toolName, limit: null } : { limit: EARLIER_CALLS_LISTED }),
                    }),
                } : {}),
                endCommandsOfTurn: async ({ turnId, signal, mayAct }) => {
                    const own = signal && dispatcher.channelOfTurn(signal);
                    const { left } = await withWorkspaceDeadline(dispatcher.endCalls({
                        sessionId, catalog, workspace, ...(own ? { own } : {}), mayAct,
                        which: (call) => call.turnId === turnId,
                        signal: AbortSignal.timeout(10_000),
                    }), "sandbox command cancel", 10_000);
                    return { left };
                },
                hasRunningCall: (turnSignal) => dispatcher.hasRunningCall(turnSignal),
                moveWaitingCallsToBackground: (turnSignal) => dispatcher.moveWaitingCallsToBackground(sessionId, managedLifetimeId!, turnSignal),
                artifacts: {
                    bindingKind: managedBindingView.kind as "dedicated" | "shared",
                    sandboxOs: managedRoutingTable.sandboxOs,
                    workspace,
                    folderRoots,
                    ...(Object.keys(folderMountRoots).length > 0 ? { folderMountRoots } : {}),
                    authorizedRoots,
                    ...(Object.keys(mountRoots).length > 0 ? { mountRoots } : {}),
                    resolveCheckoutForPath: (resolvedPath: string) => {
                        const abs = path.resolve(resolvedPath);
                        let canonical = abs;
                        try { canonical = fs.realpathSync(abs); } catch {}
                        for (const entry of checkoutEntries) {
                            if (canonical === entry.absPath || canonical.startsWith(entry.absPath + path.sep)) {
                                return entry.checkoutRef;
                            }
                        }
                        return null;
                    },
                    ...(sandboxFiles ? { sandboxFiles, shellForFile: (invocation: { toolCallId?: string; nativeTaskName?: string }) => stepsWithShell(invocation, "Write the file of an artifact") } : {}),
                    writerLeases: this.toolsSandboxRuntime.writerLeases,
                    journal: this.toolsSandboxRuntime.journal,
                    authority: this.toolsSandboxRuntime.authority,
                    holder: {
                        sandboxId: managedBindingView.sandboxId!,
                        sessionId,
                        lifetimeId: managedLifetimeId,
                        // Control-side worker file writes reserve as role='control'
                        // so they never share a checkout lease row with journaled agent calls.
                        role: "control",
                        ownerId: this.toolsSandboxRuntime.ownerId ?? this.defaultToolsSandboxOwnerId,
                        // The Worker writes, so the end of the pod says nothing about this write.
                        allocationId: null,
                    },
                },
            };
        } else {
            this.sessionManagedContexts.delete(sessionId);
            delete config.toolsSandboxManaged;
        }
        // IDENT-MANIFEST: outermost, the identity check of CLI built-ins and MCP methods (withToolIdentityDeny). Its servers
        // are this session's, those its identity was offered nothing of included, each with its trusted canonical id, so a
        // call naming one is still decided on that server's own rows.
        const toolIdentityMcpServers: McpSessionServers = new Map([...new Set([...Object.keys(effectiveMcpServers), ...identityDroppedMcpServers])]
            .map(server => [server, canonicalMcpServerId(server)] as const));
        const toolIdentitySessionToolNames = (rawSessionTools as Array<{ name?: unknown }>)
            .map((tool) => tool?.name).filter((name): name is string => typeof name === "string" && name !== "");
        const baseComposedHooksWithoutSandbox = withToolIdentityDeny(withSkillNameArgument(withWorkflowVisitDeny(withWorkspaceChangeDeny(
            nativeEnabled ? nativeSubagentHooks(effectiveSdkModel, config.hooks,
                () => this.sessions.get(sessionId)?.canAdmitNativeTask() ?? false, nativeTaskAccess, repoAgentAccess, nativeLimit,
                sdkVersion === "v2" ? sdkModelName : undefined) : config.hooks,
            workspaceTools ? {
                state: () => this.sessions.get(sessionId)?.workspaceChangeState() ?? "none",
                noteRequested: () => this.sessions.get(sessionId)?.noteWorkspaceChangeRequested(),
                extraFoldersToo: Boolean(managedRoutingTable),
            } : null,
        ), config.workflowAgentChild === true ? () => this.sessions.get(sessionId)?.workflowVisitIsDecided() === true : null)), {
            resolveCaller: () => this._toolCallerIdentityId(sessionId),
            mcpServers: toolIdentityMcpServers,
            sessionToolNames: toolIdentitySessionToolNames,
        });
        // Defense in depth: for managed sessions only, deny any unadmitted tool
        // or refused native-task call in onPreToolUse so nothing can execute on the worker.
        const baseComposedHooks = managedRoutingTable
            ? {
                ...baseComposedHooksWithoutSandbox,
                onPreToolUse: async (input: any, invocation: any) => {
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla EnforcePreToolUseDeny
                    const previous = await baseComposedHooksWithoutSandbox?.onPreToolUse?.(input, invocation);
                    if (previous?.permissionDecision === "deny") return previous;
                    const deny = (reason: string) => ({
                        ...previous,
                        permissionDecision: "deny" as const,
                        permissionDecisionReason: reason,
                    });
                    // On Windows managed sessions, native sub-agents receive NO PowerShell tools in v1;
                    // deny any child-session PowerShell call in onPreToolUse even when the Windows parent admits PowerShell.
                    // Gated to Windows so Linux child PowerShell calls keep the Linux routing refusal reason
                    // ("requires a Windows ToolsSandbox binding") rather than the Windows child-deny text.
                    const toolName = String(input?.toolName ?? "");
                    const isChild = Boolean(input?.sessionId && input.sessionId !== invocation?.sessionId);
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla EnforceWindowsChildShellDeny
                    if (managedRoutingTable.sandboxOs === "windows" && isChild) {
                        if (POWERSHELL_BUILT_IN_TOOL_NAMES.has(toolName)) {
                            return deny(`Native sub-agents cannot invoke PowerShell tool "${toolName}" in a managed ToolsSandbox session.`);
                        }
                        if (BASH_BUILT_IN_TOOL_NAMES.has(toolName)) {
                            return deny(`Native sub-agents cannot invoke shell tool "${toolName}" in a Windows managed ToolsSandbox session.`);
                        }
                    }
                    if (input?.toolName === "task") {
                        if (!managedNativeTasksAdmitted || !managedFilteredAgents) {
                            return deny("Managed sandbox session has no admitted native tasks.");
                        }
                        const args = (previous?.modifiedArgs ?? input.toolArgs) as Record<string, unknown> | undefined;
                        const agentType = String(args?.agent_type ?? "");
                        if (!managedFilteredAgents.admittedToolsByAgent.has(agentType)) {
                            const refusedEntry = managedFilteredAgents.refused.find((r) => r.name === agentType);
                            return deny(refusedEntry?.message ?? `Native task "${agentType}" is not admitted by the managed sandbox routing table.`);
                        }
                        return previous;
                    }
                    const route = managedRoutingTable!.routeFor(String(input?.toolName ?? ""));
                    if (route.route === "refuse") {
                        return deny(route.reason);
                    }
                    return previous;
                },
                // The last word on a result from this Worker: `task` is the CLI's own tool, and a host hook can replace a
                // result that boundWorkerTools already bounded.
                onPostToolUse: async (input: any, invocation: any) => {
                    const previous = await baseComposedHooksWithoutSandbox?.onPostToolUse?.(input, invocation);
                    const toolName = String(input?.toolName ?? "");
                    const { route } = managedRoutingTable.routeFor(toolName);
                    // A script gets the whole value, as in a session without a sandbox.
                    if (route === "managed_read" || route === "managed_write" || options?.workflowTools) return previous;
                    const result = previous?.modifiedResult ?? input?.toolResult;
                    const bounded = boundWorkerToolResult(toolName, result);
                    return bounded === result ? previous : { ...previous, modifiedResult: bounded as typeof result };
                },
            }
            : baseComposedHooksWithoutSandbox;
        const effectivePermissionHandler = (() => {
            const handler = (config as any).onPermissionRequest ?? approvePermissionForSession;
            const base = config.workflowInsideWorkflow === true ? workflowDefinitionMcpPermission(handler) : handler;
            const permissionBinding = agentBinding;
            const pinned = permissionBinding ? async (request: Parameters<typeof approvePermissionForSession>[0],
                invocation: Parameters<NonNullable<SessionConfig["onPermissionRequest"]>>[1]) => {
                if (request?.kind !== "mcp" || typeof request.serverName !== "string") return base(request, invocation);
                const tools = permissionBinding.tools.filter(tool => tool.mcpServerName === request.serverName);
                const declaredSource = permissionBinding.mcpSources?.[request.serverName];
                if (!mcpServed(request.serverName)) {
                    return { kind: "reject", feedback: "The MCP server is not available in this identity context." };
                }
                if (!tools.length && !declaredSource) return base(request, invocation);
                const method = mcpPermissionMethod(request, invocation);
                if (!method) return { kind: "reject", feedback: "The MCP method has no name." };
                const tool = tools.find(candidate => candidate.mcpToolName === method);
                if (!tool && !declaredSource) return { kind: "reject", feedback: "The MCP method is outside this session's pinned grant." };
                const aliases = workflowToolAliases({ name: `${request.serverName}-${method}`,
                    mcpServerName: request.serverName, mcpToolName: method });
                if (config.workflowToolLimit && !aliases.some(name => config.workflowToolLimit!.includes(name)
                    || config.workflowToolLimit!.includes(`custom:${name}`))) {
                    return { kind: "reject", feedback: "The MCP method is outside this session's tool ceiling." };
                }
                let checkOpen: () => void;
                try {
                    checkOpen = captureToolAdmission();
                    if (options?.workflowAgentTools) {
                        // Preserve the baseline's unwrapped registry check before the retried bundle load.
                        try { await this.cachedWorkflowSnapshot(sessionId, permissionBinding, undefined, false); }
                        finally { checkOpen(); }
                    }
                    const readSnapshot = async () => {
                        checkOpen();
                        try { return await this.cachedWorkflowSnapshot(sessionId, permissionBinding, undefined, true); }
                        finally { checkOpen(); }
                    };
                    const snapshot = await retryWorkflowPackageCheck(tool?.name ?? aliases[0]!, readSnapshot);
                    checkOpen();
                    if (tool) await this.checkAgentToolContract(sessionId, permissionBinding, snapshot, tool.name, Boolean(spawnBinding), tool);
                    checkOpen();
                    const sourceId = declaredSource ?? (tool
                        ? snapshot?.labels.toolSources[tool.name] ?? permissionBinding.toolSources?.[tool.name] : undefined);
                    if (sourceId) {
                        const source = this.workflowSources(snapshot).find(candidate => candidate.id === sourceId
                            && visibleCapabilitySource(candidate, permissionBinding.owner));
                        const server = source?.mcpServers[request.serverName];
                        if (!server || (server.allowedAgents && !mcpAllowlistAdmits(server.allowedAgents, capabilityAgent))) {
                            return { kind: "reject", feedback: "The declared MCP server is unavailable or access was revoked." };
                        }
                        if (server.tools && !server.tools.includes("*") && !server.tools.includes(method)) {
                            return { kind: "reject", feedback: "The MCP method is outside the declared server's tools." };
                        }
                    }
                } catch (error) {
                    return { kind: "reject", feedback: normalizeError(error).message };
                }
                const decision = await base(request, invocation);
                try { checkOpen(); }
                catch (error) { return { kind: "reject", feedback: normalizeError(error).message }; }
                // Keep the per-call pin check even when inherited policy approves the whole session.
                return decision.kind === "approve-for-session" ? { kind: "approve-once" } : decision;
            } : base;
            // Every MCP call, with or without a pinned grant, must name a server that lists the session's exact identity: a
            // session never reaches a server listed only for another identity (even one on the same provider) by naming it.
            const contextGated = async (request: Parameters<typeof approvePermissionForSession>[0],
                invocation: Parameters<NonNullable<SessionConfig["onPermissionRequest"]>>[1]) => {
                if (request?.kind === "mcp" && (typeof request.serverName !== "string"
                    || !mcpServed(request.serverName))) {
                    return { kind: "reject" as const, feedback: "The MCP server is not available in this identity context." };
                }
                return pinned(request, invocation);
            };
            return config.workflowMilestoneTurn === true
                ? workflowTestPermission(contextGated, () => this.sessions.get(sessionId)?.workflowTestSessionActive() === true)
                : contextGated;
        })();
        // Build managed workflowTools allowlist/exclusions with the same
        // `custom:<name>` + `builtin:*` rule as ordinary managed sessions, and pass
        // SDK v2's grouped `tools: { definitions, availableTools, excludedTools, largeOutput }`
        // shape for managed SDK v2 sessions while keeping Worker options byte-equal to main.
        const managedWorkflowAvailableTools = (managedRoutingTable && options?.workflowTools)
            ? [...new Set(
                options.workflowTools.tools
                    .map((tool) => tool.namespacedName ?? tool.name)
                    .filter((name) => managedRoutingTable!.routeFor(name).route !== "refuse")
                    .map((name) => `custom:${name}`),
            )]
            : undefined;
        const managedWorkflowExcludedTools = (managedRoutingTable && options?.workflowTools)
            ? [...new Set([...excludedTools, ...options.workflowTools.excludedTools, "builtin:*", "task", "wait"])]
            : undefined;
        const managedFinalAvailableTools = options?.workflowTools
            ? managedWorkflowAvailableTools
            : effectiveAvailableTools;
        const managedFinalExcludedTools = options?.workflowTools
            ? managedWorkflowExcludedTools!
            : excludedTools;
        const useManagedV2ToolsShape = Boolean(managedRoutingTable && sdkVersion === "v2");
        // The CLI saves a long tool result to a file on this Worker, where the tools of a sandbox session cannot read
        // it. So it saves none: the sandbox bounds its own results, and boundWorkerToolResult those of Worker tools.
        const noWorkerFiles = managedRoutingTable ? { largeOutput: { enabled: false } } : {};

        // Single source of truth for the final tool set offered to a managed
        // session (declared, not excluded, not v2 subagent-only, plus task when admitted).
        // Used by BOTH the offered file/search tool hint sentence AND the open-time
        // getCurrentMetadata() runtime verification.
        const expectedManagedToolNames: Set<string> | null = managedRoutingTable
            ? (() => {
                const expected = new Set<string>();
                if (options?.workflowTools && managedWorkflowAvailableTools) {
                    const declaredNames = new Set<string>(preparedSessionTools.map((t: any) => String(t.name)));
                    for (const entry of managedWorkflowAvailableTools) {
                        const bare = entry.startsWith("custom:") ? entry.slice("custom:".length) : entry;
                        if (declaredNames.has(bare)) expected.add(bare);
                    }
                } else {
                    const excludedSet = new Set<string>(managedFinalExcludedTools);
                    for (const t of preparedSessionTools) {
                        const name = String((t as any).name ?? "");
                        if (!name) continue;
                        if (excludedSet.has(name) || excludedSet.has(`custom:${name}`)) continue;
                        // On SDK v2, tools with exposure: "explicit" (subagentOnlyTools) are hidden
                        // from the parent session and omitted by getCurrentMetadata(); leave them out of
                        // the parent's offered set so both the hint and metadata check agree.
                        if (sdkVersion === "v2" && (subagentOnlySet?.has(name) || (t as any).exposure === "explicit")) continue;
                        expected.add(name);
                    }
                    if (managedFinalAvailableTools?.includes("task") && !excludedSet.has("task") && !excludedSet.has("builtin:task")) {
                        expected.add("task");
                    }
                }
                return expected;
            })()
            : null;

        if (expectedManagedToolNames) {
            const offersTask = expectedManagedToolNames.has("task");
            if (!offersTask) config.sandboxNativeTasks = new Map();
            if (repoAdoption) keepOfferedAdoption(repoAdoption.report, offersTask ? new Set(effectiveCustomAgents.map((agent) => agent.name)) : null,
                expectedManagedToolNames.has("load_skill") ? offeredSkills : new Map());
        }

        const systemMessage = isManagedSession && managedRoutingTable && expectedManagedToolNames
            ? withManagedBuiltInToolHint(
                systemMessageWithRepo,
                managedRoutingTable.admittedManagedBuiltIns
                    .map((tool) => tool.name)
                    .filter((name) => expectedManagedToolNames.has(name)),
                managedProfileInstructions,
                {
                    sandboxOs: managedRoutingTable.sandboxOs,
                    background: formatManagedBackgroundCommandHint(expectedManagedToolNames, { supportsBackground: managedProfile?.supportsBackground, noFolders: !managedSandboxWorkspace }),
                    newFolders: managedBindingView?.kind === "dedicated" && expectedManagedToolNames.has("set_session_workspace")
                        ? (managedSandboxWorkspace ? SANDBOX_NEW_FOLDERS_NOTE : SANDBOX_RESTART_NOTE) : null,
                    missingTools: managedMissingToolsHint,
                    folders: managedFoldersHint,
                    skills: expectedManagedToolNames.has("load_skill") ? managedSkillsIndex : null,
                },
            )
            : systemMessageWithRepo;

        const sessionConfig: any = {
            sessionId,
            // Sole chokepoint where tool DECLARATIONS reach the CLI (create and
            // resume share this object; ManagedSession.registerTools only
            // refreshes the client-side handler map). Pinned so tool search
            // cannot defer PilotSwarm tools out of the prompt — see
            // tool-pinning.ts for the why and the phase-2 opt-out path.
            // FU-17: under an agent state's limit, only the PilotSwarm tools it names (availableTools does not cut them).
            ...(useManagedV2ToolsShape
                ? {
                    tools: {
                        definitions: preparedSessionTools,
                        ...(managedFinalAvailableTools !== undefined ? { availableTools: managedFinalAvailableTools } : {}),
                        excludedTools: managedFinalExcludedTools,
                        ...noWorkerFiles,
                    },
                }
                : {
                    tools: preparedSessionTools,
                    ...noWorkerFiles,
                }),
            ...sdkModelConfig,
            systemMessage: systemMessage
                ? (typeof systemMessage === "string" ? { content: systemMessage } : systemMessage)
                : undefined,
            workingDirectory: managedStartFolder ?? effectiveWorkingDirectory,
            ...(workspaceAttach?.extras?.length
                ? { additionalDirectories: workspaceAttach.extras.map((extra) => extra.path) }
                : {}),
            ...(workspaceAttach ? {
                enableFileHooks: false,
                skipCustomInstructions: workspaceAttach.adopt?.instructions !== true,
            } : config.workspaceCleared ? { enableFileHooks: false } : {}),
            // A tool sandbox could have written instruction files there, and git settings that start a program.
            ...(inSandboxWritableFolder ? {
                skipCustomInstructions: true, enableOnDemandInstructionDiscovery: false, enableConfigDiscovery: false, enableHostGitOperations: false,
            } : {}),
            ...(managedRoutingTable ? {
                // Managed sessions NEVER let the worker CLI open instruction files,
                // hooks, config files, or host Git from a sandbox-writable folder, regardless of adoption.
                // Adopted instructions and skills are read by PilotSwarm via per-component O_NOFOLLOW
                // and served from the worker-private mode-0700 snapshot.
                skipCustomInstructions: true,
                enableOnDemandInstructionDiscovery: false,
                enableFileHooks: false,
                enableConfigDiscovery: false,
                enableHostGitOperations: false,
            } : {}),
            hooks: sdkVersion === "v2"
                ? withV2LifecycleHooks(baseComposedHooks as any, {
                    onToolFailure: (payload) => {
                        this.sessions.get(sessionId)?.emitDiagnosticEvent("tool.execution_failure_hook", payload);
                    },
                    sharedWorkspace: Boolean(workspaceAttach),
                    maxSubagentResponseChars: config.maxNativeSubagentResponseChars,
                    shouldBlockWorkflowAgentStop: config.workflowAgentChild === true
                        ? async () => (await this.sessions.get(sessionId)?.shouldBlockWorkflowAgentStop()) ?? null
                        : null,
                })
                : baseComposedHooks,
            onPermissionRequest: effectivePermissionHandler,
            ...(sdkVersion === "v2"
                ? {
                    state: {
                        infiniteSessions: { enabled: !options?.workflowTools },
                        skipEmbeddingRetrieval: true,
                        embeddingCacheStorage: "in-memory",
                        enableCrossSessionStore: false,
                    },
                }
                : { infiniteSessions: { enabled: true } }),
            streaming: true,
            includeSubAgentStreamingEvents: false,
            ...(!useManagedV2ToolsShape
                ? {
                    excludedTools,
                    ...(effectiveAvailableTools !== undefined ? { availableTools: effectiveAvailableTools } : {}),
                }
                : {}),
            ...(nativeEnabled && effectiveCustomAgents.length > 0 ? {
                customAgents: effectiveCustomAgents,
                customAgentsLocalOnly: true,
                excludedBuiltinAgents: NATIVE_BUILTIN_AGENTS,
            } : (managedRoutingTable ? {
                // Keep customAgentsLocalOnly + excludedBuiltinAgents even when zero native agents are admitted.
                customAgents: [],
                customAgentsLocalOnly: true,
                excludedBuiltinAgents: NATIVE_BUILTIN_AGENTS,
            } : { customAgents: [] })),
            ...(sessionSkillDirectories.length && { skillDirectories: sessionSkillDirectories }),
            ...(Object.keys(cliMcpServers).length > 0 && { mcpServers: cliMcpServers }),
            ...(options?.workflowTools ? {
                ...(!useManagedV2ToolsShape
                    ? {
                        availableTools: managedRoutingTable
                            ? managedWorkflowAvailableTools
                            : options.workflowTools.tools.map(tool => tool.namespacedName ?? tool.name),
                        excludedTools: managedRoutingTable
                            ? managedWorkflowExcludedTools
                            : [...new Set([...excludedTools, ...options.workflowTools.excludedTools, "task", "wait"])],
                        largeOutput: { enabled: false },
                    }
                    : {}),
                skillDirectories: [],
                customAgents: [],
                enableFileHooks: false,
                skipCustomInstructions: true,
                ...(sdkVersion === "v1" ? { infiniteSessions: { enabled: false } } : {}),
                onPermissionRequest: workflowToolPermission,
            } : {}),
        };
        // 3a-2: custom agents and file hooks follow the bound identity's frozen policy.session (any identity, by name).
        if (!identitySession.customAgents) sessionConfig.customAgents = [];
        if (!identitySession.fileHooks) sessionConfig.enableFileHooks = false;
        if (identityRestricted) {
            // An identity session gets only the MCP servers that serve "user" (kept above), and its permission requests
            // are refused unless they name an allowlisted PilotSwarm tool or a listed tool of a kept MCP server. Anything
            // else is denied.
            const identityInner = typeof sessionConfig.onPermissionRequest === "function"
                ? sessionConfig.onPermissionRequest : approvePermissionForSession;
            sessionConfig.onPermissionRequest = async (request: any, invocation: any) => {
                // An offered PilotSwarm tool goes to its handler, where the guard routes it (identityToolRoute). A denied tool
                // (IDENTITY_DENIED_TOOLS) is never offered; one that is listed anyway is refused below by its route.
                if (request?.kind === "custom-tool" && agentToolAllowlist?.includes(request.toolName)
                    && identityToolRoute(request.toolName, identityContext, identityFlags, mcpCallerIdentityId) !== "refuse-denied") {
                    return identityInner(request, invocation);
                }
                // The CLI shell and file tools (offered above when the identity sees them; the pre-tool hook decides each
                // call on the tool's own row) ask as shell, read or write: no identity-only shell exclusion.
                if ((request?.kind === "shell" || request?.kind === "read" || request?.kind === "write") && identityShellTools.length > 0) {
                    return identityInner(request, invocation);
                }
                if (request?.kind === "url" && identityShellTools.includes("web_fetch")) return identityInner(request, invocation);
                if (request?.kind === "mcp" && identityMcpToolPermitted(effectiveMcpServers, request.serverName, request.toolName,
                    workflowToolAllowlist)) {
                    return identityInner(request, invocation);
                }
                // An MCP tool is named as its CLI filter is (mcp:<server>-<tool>); it is never classified, so it is stamp.
                const name = request?.kind === "custom-tool" ? request.toolName
                    : request?.kind === "mcp" && request.serverName && request.toolName ? `mcp:${request.serverName}-${request.toolName}`
                    : request?.kind;
                // The facts group follows the facts setting: off, the IDENTITY_FACTS_DISABLED refusal; on, its route decides.
                if (typeof name === "string" && !identityFlags.facts && isIdentityFactsOffTool(name)) {
                    return { kind: "reject", feedback: identityFactsDisabledError().message };
                }
                const refused = identityRouteRefusal(name, identityToolRoute(name, identityContext, identityFlags, mcpCallerIdentityId))
                    ?? identityRouteRefusal(name, "refuse-stamp")!;
                return { kind: "reject", feedback: `${refused.code}: ${refused.message}` };
            };
        }
        if (agentCeiling) {
            // The ceiling's last word on every request: a platform tool it does not name, or an MCP server the agent does not
            // declare, is refused before its handler, relay or upstream runs.
            const ceilingInner = typeof sessionConfig.onPermissionRequest === "function"
                ? sessionConfig.onPermissionRequest : approvePermissionForSession;
            const offered = new Set(agentToolAllowlist ?? []);
            sessionConfig.onPermissionRequest = async (request: any, invocation: any) => {
                if (request?.kind === "mcp") {
                    if (typeof request.serverName !== "string" || !agentOwnMcpNames.has(request.serverName)
                        || !Object.hasOwn(effectiveMcpServers, request.serverName)) {
                        return { kind: "reject", feedback: "AGENT_TOOL_CEILING: this agent does not use that MCP server." };
                    }
                    return ceilingInner(request, invocation);
                }
                const name = request?.kind === "custom-tool" ? request.toolName : request?.kind;
                if (request?.kind === "custom-tool" && typeof name === "string" && (offered.has(name) || offered.has(`custom:${name}`))) {
                    return ceilingInner(request, invocation);
                }
                // The CLI asks for its own tools by kind (shell, read, write, url), not by name.
                if (request?.kind !== "custom-tool" && typeof name === "string"
                    && (offered.has(name) || cliToolsOfPermissionKind(name).some((tool) => offered.has(tool)))) return ceilingInner(request, invocation);
                return { kind: "reject", feedback: `AGENT_TOOL_CEILING: ${String(name ?? "this tool")} is outside this agent's tools.` };
            };
        }
        // What a workflow this session starts inherits (captureWorkflowToolBinding). Recorded here for the warm path and
        // again once a new ManagedSession is stored below: the turn-0 reset, the epoch start and a rebind (a model or
        // effort switch, a capability selection such as use_package) forget the warm session and this record with it.
        const workflowParentConfig = {
            model: effectiveModel,
            reasoningEffort: config.reasoningEffort,
            contextTier: config.contextTier,
            workspace: config.workspace ? structuredClone(config.workspace) : undefined,
            workspaceDefaults: config.resolvedWorkspaceDefaults !== undefined
                ? config.resolvedWorkspaceDefaults
                : workflowWorkspaceDefaultsSnapshot(config.workspaceAttach),
            // Only the Worker hands on a path. A session with a sandbox has folders, and each session finds them on its own.
            workingDirectory: config.workspace || isManagedSession ? undefined : effectiveWorkingDirectory,
            boundAgentName: config.boundAgentName,
            boundAgentPackageId: config.boundAgentPackageId,
            boundAgentSource: config.boundAgentSource,
            namedAgentToolAdditions: config.namedAgentToolAdditions,
            detachedPackageToolPolicy: config.detachedPackageToolPolicy,
            toolNames: effectiveSerializableConfig.toolNames ? [...effectiveSerializableConfig.toolNames] : undefined,
            agentIdentity: config.agentIdentity,
            excludedTools: [...excludedTools],
        };
        this.workflowParentConfigs.set(sessionId, workflowParentConfig);
        if (options?.workflowAgentTools) this.workflowParentAgentTools.set(sessionId, options.workflowAgentTools);
        else this.workflowParentAgentTools.delete(sessionId);

        let copilotSession: CopilotSession;

        // 1. Check if already in memory (warm) — update config in case
        //    tools were registered after the session was first created.
        const existing = this.sessions.get(sessionId);
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open
        if (existing?.runtimeLost && turnIndex !== 0) {
            // Issue 329: the runtime this warm session ran on exited. The
            // handle can never run again: drop it and resume below on a fresh
            // client, from the local files or the last committed snapshot.
            // (Turn 0 discards any warm handle through the reset below.)
            console.warn(
                `[SessionManager] the Copilot runtime of warm session ${sessionId} exited; ` +
                `dropping the warm session and resuming it on a fresh runtime.`,
            );
            await this._cancelAndDisconnect(sessionId, existing, "a runtime loss");
            this._forgetWarmSession(sessionId);
        } else if (existing) {
            const inheritedPolicyChanged = spawnBinding?.inMemory?.policy === true
                && existing.requiresInheritedPolicyRebind(config);
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open
            if (turnIndex === 0) {
                console.warn(
                    `[SessionManager] stale in-memory Copilot session found for turn 0 (${sessionId}); ` +
                    `discarding it and creating a fresh session.`,
                );
                await this._resetSessionState(sessionId);
                // The reset forgets the client binding; this turn still runs on `client`.
                this.sessionClientKeys.set(sessionId, desiredClientKey);
            } else if (epochStart) {
                console.warn(
                    `[SessionManager] epoch-start for ${sessionId} (epoch ${transcriptEpoch}); ` +
                    `discarding the warm Copilot session of the previous epoch.`,
                );
                await this._cancelAndDisconnect(sessionId, existing, "an epoch start");
                this._forgetWarmSession(sessionId);
            } else if (bindingChanged || inheritedPolicyChanged || existing.requiresModelRebind(config)
                || (newVisit && (await bindingRecord?.read)?.workflowReadmissionBinding)
                || (identityRestricted && mcpRelay?.takeSignInPending?.(sessionId) === true)) {
                // A relayed MCP server that answered sign-in pending was dropped by the CLI: resume, so it connects again.
                console.warn(
                    `[SessionManager] model or agent configuration changed for ${sessionId}; ` +
                    `disconnecting warm Copilot session so it can resume with the updated configuration.`,
                );
                await this._cancelAndDisconnect(sessionId, existing, "a rebind");
                this._forgetWarmSession(sessionId);
            } else {
                this.sessionAgentCopies.set(sessionId, boundAgentCopy);
                config.nativeTaskAccess = existing.getNativeTaskAccess();
                existing.updateConfig(config);
                // A new turn: an earlier turn's decided visit no longer closes its tools (issue I1).
                existing.resetWorkflowToolsOpen();
                if (agentBindingRefusal) existing.closeWorkflowTools();
                existing.setWorkflowDelegationRefusal(agentBindingRefusal);
                existing.setWorkflowUnavailableTools(workflowUnavailableToolMessages(workflowSnapshot));
                existing.setLoadedSkillCatalog(loadedSkillCatalog);
                existing.setAdoptedSkillCatalog(managedAdoptedSkillCatalog);
                if (config.baseAgentPolicy?.version === "v2") {
                    existing.setSkillCatalog(await this._skillCatalogForSession(sessionId, v2Owner));
                }
                return existing;
            }
        }

        const localExists = fs.existsSync(sessionDir);
        let storedExists = false;
        if (this.sessionStore) {
            try {
                storedExists = await this.sessionStore.exists(sessionId, transcriptEpoch || undefined);
            } catch (error: unknown) {
                emitSessionManagerTrace(
                    sessionId,
                    `session-store exists probe failed turnIndex=${turnIndex ?? "unknown"} error=${normalizeError(error).message}`,
                    { trace, level: "warn" },
                );
                storedExists = false;
            }
        }
        emitSessionManagerTrace(
            sessionId,
            `resume probe turnIndex=${turnIndex ?? "unknown"} localExists=${localExists} storedExists=${storedExists} inMemory=${this.sessions.has(sessionId)}`,
            { trace },
        );

        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, OpenFail, Lossy, LossyFail
        if (turnIndex === 0) {
            if (localExists || storedExists) {
                console.warn(
                    `[SessionManager] stale persisted Copilot session found for turn 0 (${sessionId}); ` +
                    `discarding it and creating a fresh session.`,
                );
                await this._resetSessionState(sessionId);
                this.sessionClientKeys.set(sessionId, desiredClientKey);
            }

            copilotSession = await createSession();
        } else if (epochStart) {
            // Session regeneration: first turn of a fresh epoch whose chain is
            // empty (the caller verified via the lifecycle preamble). Epoch-
            // aware reset — the previous epochs' snapshots are NEVER touched;
            // only the local dir and the SDK's own registration go.
            emitSessionManagerTrace(
                sessionId,
                `epoch-start create epoch=${transcriptEpoch}: discarding local dir, creating fresh SDK session`,
                { trace },
            );
            await this._resetSessionStateForEpoch(sessionId, transcriptEpoch);
            this.sessionClientKeys.set(sessionId, desiredClientKey);
            copilotSession = await createSession();
            // Birth marker: the preamble's epoch invariant refuses to trust a
            // markerless dir under epoch >= 1, so stamp the incarnation the
            // moment it exists (version 0 = no commit yet).
            if (transcriptEpoch > 0) {
                try {
                    writeSnapshotMarker(sessionDir, { version: 0, epoch: transcriptEpoch });
                } catch { /* marker is rewritten on first commit */ }
            }
        } else if (turnIndex != null && turnIndex > 0) {
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open
            if (fs.existsSync(sessionDir)) {
                emitSessionManagerTrace(sessionId, "turn>0 resuming from local session directory", { trace });
                copilotSession = await resumeSession();
            } else if (this.sessionStore && storedExists) {
                emitSessionManagerTrace(sessionId, "turn>0 hydrating from session store before resume", { trace });
                try {
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, OpenFail
                    await this.sessionStore.hydrate(sessionId, transcriptEpoch || undefined);
                } catch (error: unknown) {
                    emitSessionManagerTrace(
                        sessionId,
                        `turn>0 hydrate before resume failed error=${normalizeError(error).message}`,
                        { trace, level: "warn" },
                    );
                    throw error;
                }
                if (!fs.existsSync(sessionDir)) {
                    emitSessionManagerTrace(
                        sessionId,
                        "turn>0 hydrate reported success but no local session directory was restored",
                        { trace, level: "warn" },
                    );
                    throw this._missingSessionStateError(sessionId, turnIndex, " Hydration completed but no local session directory was restored.");
                }
                emitSessionManagerTrace(sessionId, "turn>0 hydrate restored local session directory; resuming session", { trace });
                copilotSession = await resumeSession();
            } else {
                emitSessionManagerTrace(
                    sessionId,
                    `turn>0 missing resumable state localExists=${localExists} storedExists=${storedExists}`,
                    { trace, level: "warn" },
                );
                throw this._missingSessionStateError(sessionId, turnIndex);
            }
        } else {
            // Backward-compatible permissive path for older orchestration versions.
            if (fs.existsSync(sessionDir)) {
                copilotSession = await resumeSession();
            } else if (this.sessionStore) {
                try {
                    await this.sessionStore.hydrate(sessionId);
                    if (fs.existsSync(sessionDir)) {
                        copilotSession = await resumeSession();
                    } else {
                        copilotSession = await createSession();
                    }
                } catch {
                    copilotSession = await createSession();
                }
            } else {
                copilotSession = await createSession();
            }
        }

        // Firm runtime check at managed session open AND after every
        // model/rebind change (main session; sub-agents are covered by the CI matrix; never called
        // on Worker sessions). Refuses missing getCurrentMetadata, disconnects & returns
        // retryable PROVIDER_UNAVAILABLE on RPC throw or non-array tools response, and
        // returns non-retryable CATALOG_MISMATCH on any name or catalog built-in schema difference.
        if (managedRoutingTable) {
            const disconnectRejected = async () => {
                try {
                    await (copilotSession as any).disconnect?.();
                } catch { /* best-effort teardown of rejected session */ }
            };
            const toolsRpc = (copilotSession as any)?.rpc?.tools;
            if (typeof toolsRpc?.getCurrentMetadata !== "function") {
                await disconnectRejected();
                throw new ToolsSandboxProviderError({
                    code: "CATALOG_MISMATCH",
                    retryable: false,
                    message: `Managed session "${sessionId}" Copilot runtime does not expose rpc.tools.getCurrentMetadata; refusing to open without verifying visible tools.`,
                });
            }
            const expectedToolNames = expectedManagedToolNames!;
            let metadata: any;
            try {
                if (typeof toolsRpc.initializeAndValidate === "function") {
                    await toolsRpc.initializeAndValidate();
                }
                metadata = await toolsRpc.getCurrentMetadata();
            } catch (err: unknown) {
                await disconnectRejected();
                throw new ToolsSandboxProviderError({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.PROVIDER_UNAVAILABLE,
                    message: `Managed session "${sessionId}" CLI tool metadata verification failed: ${normalizeError(err).message}`,
                });
            }
            if (!metadata || !Array.isArray(metadata.tools)) {
                await disconnectRejected();
                throw new ToolsSandboxProviderError({
                    code: "PROVIDER_UNAVAILABLE",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.PROVIDER_UNAVAILABLE,
                    message: `Managed session "${sessionId}" CLI tool metadata is unavailable (missing tools array).`,
                });
            }
            const actualToolNames = new Set<string>(
                metadata.tools
                    .map((tool: any) => (typeof tool?.name === "string" ? tool.name : ""))
                    .filter((name: string) => name.length > 0),
            );
            const missingTools = [...expectedToolNames].filter((name) => !actualToolNames.has(name)).sort();
            const optionalExplicitTools = sdkVersion === "v2" && subagentOnlySet ? subagentOnlySet : null;
            const extraTools = [...actualToolNames]
                .filter((name) => !expectedToolNames.has(name) && !optionalExplicitTools?.has(name))
                .sort();
            // For admitted catalog built-ins present in the expected set, also verify
            // canonical RFC 8785 JSON schema equality between CLI metadata parameters and catalog.tools.
            const expectedBuiltInSchemas = new Map<string, string>();
            for (const desc of managedRoutingTable.admittedManagedBuiltIns.map(declaredBuiltInTool)) {
                if (!expectedToolNames.has(desc.name)) continue;
                const rawSchema = desc.inputSchema !== undefined && desc.inputSchema !== null
                    ? desc.inputSchema
                    : (desc.parameters !== undefined && desc.parameters !== null ? desc.parameters : EMPTY_MANAGED_TOOL_SCHEMA);
                expectedBuiltInSchemas.set(desc.name, canonicalizeJsonRfc8785(stripUndefinedSchemaFields(rawSchema)));
            }
            const schemaMismatches: string[] = [];
            for (const tool of metadata.tools) {
                const name = typeof tool?.name === "string" ? tool.name : "";
                if (!name || !expectedBuiltInSchemas.has(name)) continue;
                const rawSchema = tool.input_schema ?? tool.parameters ?? tool.inputSchema ?? EMPTY_MANAGED_TOOL_SCHEMA;
                const actualSchema = canonicalizeJsonRfc8785(rawSchema);
                if (actualSchema !== expectedBuiltInSchemas.get(name)) {
                    schemaMismatches.push(name);
                }
            }
            schemaMismatches.sort();
            if (missingTools.length > 0 || extraTools.length > 0 || schemaMismatches.length > 0) {
                await disconnectRejected();
                const diffs: string[] = [];
                if (missingTools.length > 0) diffs.push(`missing=[${missingTools.join(", ")}]`);
                if (extraTools.length > 0) diffs.push(`extra=[${extraTools.join(", ")}]`);
                if (schemaMismatches.length > 0) diffs.push(`schemaMismatch=[${schemaMismatches.join(", ")}]`);
                throw new ToolsSandboxProviderError({
                    code: "CATALOG_MISMATCH",
                    retryable: false,
                    message: `Managed session "${sessionId}" CLI tool metadata does not match expected catalog (${diffs.join("; ")}).`,
                });
            }
        }

        if (nativeTaskAccess) (copilotSession as any).on((event: any) => nativeTaskAccess.observe(event));
        if (repoAgentAccess) (copilotSession as any).on((event: any) => repoAgentAccess.observe(event));
        const managed = new ManagedSession(sessionId, copilotSession, config);
        if (sdkVersion === "v2") {
            const recovery = (copilotSession as any)?.transcriptRecovery;
            if (recovery && ((Array.isArray(recovery.invalidLineNumbers) && recovery.invalidLineNumbers.length > 0)
                || recovery.sessionStartMoved === true)) {
                managed.setPendingTranscriptRecovery({
                    plannedBackupPath: String(recovery.plannedBackupPath ?? ""),
                    invalidLineNumbers: Array.isArray(recovery.invalidLineNumbers) ? [...recovery.invalidLineNumbers] : [],
                    sessionStartMoved: Boolean(recovery.sessionStartMoved),
                });
            }
        }
        this._bindRuntimeWatch(managed, client);
        managed.setWorkflowDelegationRefusal(agentBindingRefusal);
        if (agentBindingRefusal) managed.closeWorkflowTools();
        managed.setWorkflowUnavailableTools(workflowUnavailableToolMessages(workflowSnapshot));
        // The `load_skill` catalog (progressive discovery) — held on the
        // managed session, NEVER in the CLI's session config. Shared skills
        // plus this session owner's own private ones.
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla OpenFail
        managed.setSkillCatalog(prefetchedManagedSkillCatalog ?? await this._skillCatalogForSession(sessionId, v2Owner));
        managed.setLoadedSkillCatalog(loadedSkillCatalog);
        managed.setAdoptedSkillCatalog(managedAdoptedSkillCatalog);
        // The facts accessor a worker-registered tool sees as
        // `invocation.facts`. Built HERE, next to the fact tools, because the
        // store lives on this manager; the session config is serialisable
        // and cannot carry functions.
        managed.setFactsAccessor(createToolFactsAccessor({
            factStore: this.factStore,
            durableSessionId: sessionId,
            rootSessionId: catalogRow?.rootSessionId ?? null,
            agentId: effectiveSerializableConfig.agentIdentity ?? null,
            factsDisabled: identityRestricted && !identityTreeSettingFlags(config).facts,
        }));
        this._setWarmSession(sessionId, managed, client);
        if (bindingRecord) this.workflowBindingRecords.set(sessionId, bindingRecord);
        if (snapshotRecord) this.workflowSnapshots.set(sessionId, snapshotRecord);
        this.workflowParentConfigs.set(sessionId, workflowParentConfig);
        if (options?.workflowAgentTools) this.workflowParentAgentTools.set(sessionId, options.workflowAgentTools);
        else this.workflowParentAgentTools.delete(sessionId);
        this.sessionAgentCopies.set(sessionId, boundAgentCopy);
        this.sessionBindingFingerprints.set(sessionId, bindingFingerprint);
        const promptLayers = buildEffectivePromptLayers(this.workerDefaults, config, sessionOwnerKey, boundAgentCopy ?? null);
        if (promptLayers.length > 0 && this.sessionCatalog) {
            void this.sessionCatalog.recordEvents(sessionId, [{
                eventType: "session.prompt_layers",
                data: buildPromptLayersEventPayload(promptLayers),
            }]).catch(() => {});
        }
        return managed;
    }

    /** Get a session by ID (null if not in memory on this node). */
    get(sessionId: string): ManagedSession | null {
        return this.sessions.get(sessionId) ?? null;
    }

    /**
     * Issue 329 (review S9): the warm session a caller may run RPCs on. A handle whose Copilot runtime exited stays in
     * the map until its next turn drops it, but it can never run again, so it counts as absent: the caller resumes the
     * session on a fresh runtime (getOrCreate drops the dead handle) or reports the session unavailable.
     */
    private usableWarmSession(sessionId: string): ManagedSession | undefined {
        const managed = this.sessions.get(sessionId);
        return managed && !managed.runtimeLost ? managed : undefined;
    }

    /** Root directory holding per-session state dirs. */
    getSessionStateDir(): string {
        return this.sessionStateDir;
    }

    /** Release snapshots with their SDK handle; application tools survive ordinary hydration. */
    private _forgetWarmSession(sessionId: string): void {
        this.workerDefaults.identityMcpRelay?.()?.closeSession(sessionId);
        this._closeMcpDispatch(sessionId);
        this.sessions.get(sessionId)?.closeWorkflowTools();
        this.sessions.delete(sessionId);
        // Releases the session's client: when it was the client's last user
        // (or the session moved to another key), its idle timer starts.
        const boundClient = this.warmSessionClients.get(sessionId);
        this.warmSessionClients.delete(sessionId);
        this._noteClientMaybeIdle(boundClient);
        this.workflowBindingRecords.delete(sessionId);
        this.workflowSnapshots.delete(sessionId);
        this.workflowParentConfigs.delete(sessionId);
        this.workflowParentAgentTools.delete(sessionId);
        this.sessionAgentCopies.delete(sessionId);
        this.sessionBindingFingerprints.delete(sessionId);
        this.sessionSdkVersions.delete(sessionId);
        this.sessionModelRoutings.delete(sessionId);
        if (readWorkflowToolBinding(this.sessionConfigs.get(sessionId)?.toolGrant)?.inMemory) {
            this.sessionConfigs.delete(sessionId);
        }
    }

    /**
     * Destroy the in-memory ManagedSession only — disk state untouched.
     * Used by the lifecycle preamble before overwriting local files with a
     * hydrated snapshot (a warm session bound to the old files must not
     * survive the swap). Caller holds the per-session run-turn lock.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Hyd, Rec, Adopt
    async dropWarmSession(sessionId: string): Promise<void> {
        const existing = this.sessions.get(sessionId);
        if (existing) {
            await this._cancelAndDisconnect(sessionId, existing, "a hydrate");
        }
        this._forgetWarmSession(sessionId);
        // Resolves once the session's STDIO server processes are reaped.
        await this.mcpHostTeardowns.get(sessionId);
    }

    /**
     * Stop a warm session's background shells and agent tasks before its
     * handle is dropped (dehydrate, eviction, destroy, invalidation, reset,
     * rebind, hydrate, client change; a shutdown lists and kills them around
     * the stop instead, _listSessionShells). disconnect() and the
     * client's stop() leave them running: a tool shell runs in its own
     * session (setsid) and outlives the runtime. A resumed handle does not
     * see them either (CLI 1.0.83: tasks.list() is empty after disconnect and
     * resume), so no later teardown could find them (review R2; #331). One
     * deadline covers the cancel: a CLI frozen by a hung mount must not hold
     * the caller (review R9), and a cancel still running after it signals
     * nothing more. Never throws.
     */
    private async _cancelSessionShells(
        sessionId: string,
        managed: ManagedSession | undefined,
        reason: string,
        deadlineMs = WORKSPACE_RELEASE_DEADLINE_MS,
    ): Promise<number> {
        if (!managed || typeof managed.cancelBackgroundTasks !== "function") return 0;
        const deadline = Date.now() + deadlineMs;
        // The kill gets only what the cancel left of the deadline; the cancel's budget is read from the same deadline.
        const outcome = await this._endSessionShells(sessionId, managed,
            () => cancelBackgroundTasksWithin(managed, "task cancel", Math.max(0, deadline - Date.now())), deadline);
        if ("error" in outcome) {
            emitSessionManagerTrace(sessionId, `background tasks not cancelled before ${reason}: ${normalizeError(outcome.error).message}`, { level: "warn" });
        } else if (outcome.cancelled > 0 && !outcome.lost) {
            emitSessionManagerTrace(sessionId, `cancelled ${outcome.cancelled} background task(s) before ${reason}`);
        }
        return outcome.cancelled;
    }

    /**
     * Issue 385: run a teardown's task cancel, or, once the runtime has exited, kill the shells it last listed instead
     * (its exit usually did). A cancel that fails because the runtime exited meanwhile falls back to that kill. A
     * cancel that fails while the runtime still runs leaves the shells listed: the handle's exit watch ends them if
     * the runtime exits later (ManagedSession.destroy). The kill, like the cancel, reads and signals nothing after the
     * caller's `deadline` (Date.now() ms). Never throws.
     */
    private async _endSessionShells(
        sessionId: string,
        managed: ManagedSession,
        cancel: () => Promise<number>,
        deadline: number,
    ): Promise<{ cancelled: number; lost?: true; error?: unknown }> {
        if (managed.runtimeLost) return { cancelled: this._killShellsOfLostRuntime(sessionId, managed, deadline), lost: true };
        try {
            const cancelled = await cancel();
            if (typeof managed.shellsCancelled === "function") managed.shellsCancelled();
            return { cancelled };
        } catch (error: unknown) {
            return { cancelled: managed.runtimeLost ? this._killShellsOfLostRuntime(sessionId, managed, deadline) : 0, error };
        }
    }

    /**
     * Issue 385: SIGKILL the shells a session listed while its runtime ran, once that runtime exited
     * (ManagedSession.killShellsOfLostRuntime), until the caller's `deadline`. Returns how many it signalled. Never
     * throws.
     */
    private _killShellsOfLostRuntime(sessionId: string, managed: ManagedSession, deadline: number): number {
        if (typeof managed.killShellsOfLostRuntime !== "function") return 0;
        // The teardown drops the handle, so this is the last kill: it signals what a partial process table shows, and a
        // shell it does not confirm is not tried again (review V-3).
        try {
            const shells = managed.killShellsOfLostRuntime({ deadline });
            if (!shells) return 0;
            if (shells.tracked > 0) {
                emitSessionManagerTrace(sessionId, `after its Copilot runtime exited: ${describeLostRuntimeShells(shells, "none")}`,
                    { level: lostRuntimeShellsLevel(shells) });
            }
            return shells.ended;
        } catch (error: unknown) {
            const listed = typeof managed.listedShells === "function" ? managed.listedShells().length : 0;
            emitSessionManagerTrace(sessionId, `after its Copilot runtime exited: ${describeLostRuntimeShells({
                tracked: listed, ended: 0, unbound: 0, unconfirmed: listed, stale: false, listed: true, error,
            }, "none")}`, { level: "warn" });
            return 0;
        }
    }

    /**
     * _cancelSessionShells, then the handle's disconnect, under one deadline (review 377 SF-6, #396): a CLI that is
     * live but hung costs the caller that deadline once, not once for the cancel and again for the disconnect. Past
     * it, the disconnect settles in the background and the caller drops the handle anyway. Propagates an error thrown
     * by _cancelSessionShells, and when `rethrowDisconnectError` is set, rethrows a pre-deadline disconnect error;
     * deadline timeouts and all other disconnect errors are traced and swallowed.
     */
    private async _cancelAndDisconnect(
        sessionId: string,
        managed: ManagedSession,
        reason: string,
        deadlineMs = WORKSPACE_RELEASE_DEADLINE_MS,
        options?: { rethrowDisconnectError?: boolean },
    ): Promise<void> {
        const deadline = Date.now() + deadlineMs;
        await this._cancelSessionShells(sessionId, managed, reason, deadlineMs);
        let disconnectFailed = false;
        const disconnecting = Promise.resolve()
            .then(() => managed.destroy({ deadline }))
            .catch((error: unknown) => {
                disconnectFailed = true;
                throw error;
            });
        try {
            await withWorkspaceDeadline(disconnecting, "disconnect", Math.max(0, deadline - Date.now()));
        } catch (error: unknown) {
            disconnecting.catch(() => {});
            emitSessionManagerTrace(sessionId, `disconnect before ${reason} not confirmed: ${normalizeError(error).message}`, { level: "warn" });
            if (options?.rethrowDisconnectError && disconnectFailed) throw error;
        }
    }

    /**
     * A worker shutdown's half of _cancelSessionShells: list a warm session's running shells without stopping them, so
     * that CopilotClient.stop stays the first thing to end a running model turn (shutdown). The caller kills them once
     * the runtime has stopped (killListedShells). Never throws: on an error or at the deadline it returns the shells
     * the session last listed while its runtime ran (issue 385).
     */
    private async _listSessionShells(sessionId: string, managed: ManagedSession, reason: string, deadlineMs: number): Promise<ListedShell[]> {
        if (typeof managed.listBackgroundShells !== "function") return [];
        const listedEarlier = () => (typeof managed.listedShells === "function" ? managed.listedShells() : []);
        // Issue 385: no CLI is left to ask; its exit usually ended these already.
        if (managed.runtimeLost) return listedEarlier();
        try {
            // Issue 456: the timer cannot stop the list's synchronous table read; the list itself starts none after it.
            return await withWorkspaceDeadline(managed.listBackgroundShells([], { deadline: Date.now() + deadlineMs }), "task list", deadlineMs);
        } catch (error: unknown) {
            // Issue 385 (review SF-1): fall back to the shells it last listed while it ran.
            const listed = listedEarlier();
            emitSessionManagerTrace(sessionId, `background shells not listed before ${reason}: ${normalizeError(error).message}`
                + (listed.length > 0 ? `; using the ${listed.length} listed earlier` : ""), { level: "warn" });
            return listed;
        }
    }

    /**
     * Dehydrate a session: snapshot to the session store, release in-memory state.
     *
     * Order of operations matters here. The Copilot SDK's `disconnect()` is
     * documented to preserve the on-disk session directory intact (verified
     * empirically against @github/copilot 1.0.36). We:
     *   1. Take a pre-destroy checkpoint of the live directory as a safety net.
     *   2. Disconnect the in-memory session, retrying with `resumeSession` if
     *      the connection was already torn down (e.g. CLI process died).
     *   3. Persist the post-disconnect snapshot to the session store. This
     *      is a single-shot attempt because the SDK does not asynchronously
     *      flush after disconnect: the files either exist or they don't.
     *   4. If the post-disconnect snapshot is missing (which would indicate
     *      a future SDK regression), fall back to the pre-destroy checkpoint.
     */
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla LegacyProbe, LegacyStep, LegacyDelete
    async dehydrate(sessionId: string, reason: string, options?: { trace?: SessionTraceWriter; lockHeld?: boolean; onCheckpointFallback?: () => void }): Promise<{ unpublished: string } | void> {
        if (!options?.lockHeld) {
            return this._withSessionLock(
                sessionId,
                "dehydrate",
                () => this._dehydrateUnlocked(sessionId, reason, options),
                { trace: options?.trace },
            );
        }
        return this._dehydrateUnlocked(sessionId, reason, options);
    }

    /**
     * Reviews M1 (#376) and MF-1/MF-2 (#382): why the legacy paths (dehydrate, the safety checkpoint, the eviction
     * sweep) must not write this session's local files to the store, or null when they may. A dirty turn sentinel
     * means the files hold a turn that never committed: its runtime died, or it was cut. A cut mark (markTurnCut)
     * means a cut attempt of a turn that runs again; sentinels are written only for lifecycle turns, so the mark
     * blocks on its own. Publishing either would put a torn conversation over the last commit (or create one where
     * nothing was committed). A versioned commit is never refused here: it clears the sentinel itself. Called under
     * the session lock, before any archive is built.
     */
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla LegacyProbe, IdleSweepLocalDelete, IdleSweepProbe, DrainStart, SweepDecide
    private _legacyPublishBlocker(sessionId: string): "dirty_turn" | "turn_cut" | null {
        if (readTurnSentinel(path.join(this.sessionStateDir, sessionId))) return "dirty_turn";
        return this.isTurnCut(sessionId) ? "turn_cut" : null;
    }

    // TLA+: docs/formal/session-consistency/TurnConsistency.tla SweepProbe, SweepUpload
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla LegacyProbe, LegacyStep, LegacyDelete, LegacyDeleteCrash
    private async _dehydrateUnlocked(sessionId: string, reason: string, options?: { trace?: SessionTraceWriter; onCheckpointFallback?: () => void }): Promise<{ unpublished: string } | void> {
        const DESTROY_MAX_RETRIES = 3;
        const trace = options?.trace;
        let lastDestroyError: Error | undefined;
        const sessionDir = path.join(this.sessionStateDir, sessionId);
        let checkpointPrepared = false;
        // Captured before destroy so we can tell whether a pre-destroy safety
        // checkpoint exists. Absence of local files is not benign by itself:
        // this dehydrate may have landed on a different worker after a prior
        // live turn, so the activity layer must treat missing state as lossy.
        const sessionDirExistedPreDestroy = fs.existsSync(sessionDir);

        emitSessionManagerTrace(sessionId, `dehydrate start reason=${reason}`, { trace });

        // Reviews M1 (#376) and MF-1/MF-2 (#382): files holding an uncommitted or cut turn are not published, neither
        // by the safety checkpoint nor by the archive below. The last committed snapshot (or none) stays authoritative.
        // The warm handle is dropped with a bounded wait (its runtime may be gone; a workspace session's background
        // shells are cancelled) and the local dir is kept: the next turn's lifecycle preamble discards the uncommitted
        // turn, and the eviction sweep deletes the dir if no turn comes. The cut mark stays until that cleanup. This is
        // not an error: the caller gets `{ unpublished }` and reports it as an unpublished snapshot, as after the lost
        // or cut turn itself, so the orchestration goes on as after a dehydrate.
        const publishBlocker = this.sessionStore ? this._legacyPublishBlocker(sessionId) : null;
        if (publishBlocker) {
            await this.invalidateWarmSession(sessionId, { lockHeld: true, destroyDeadlineMs: UNPUBLISHED_DESTROY_DEADLINE_MS })
                .catch(() => {});
            emitSessionManagerTrace(
                sessionId,
                `dehydrate did not publish (${publishBlocker}): the local files hold an uncommitted turn; the store keeps its last commit`,
                { trace, level: "warn" },
            );
            console.warn(
                `[SessionManager] dehydrate of ${sessionId} (reason=${reason}) did not publish its local files: ` +
                `they hold an uncommitted turn (${publishBlocker}); the store keeps its last commit.`,
            );
            this._forgetTurnState(sessionId);
            return { unpublished: publishBlocker };
        }

        if (this.sessionStore && sessionDirExistedPreDestroy) {
            try {
                emitSessionManagerTrace(sessionId, "pre-dehydrate checkpoint start", { trace });
                // TLA+: docs/formal/session-orchestration/SnapshotStore.tla LegacyProbe, LegacyStep
                await this.sessionStore.checkpoint(sessionId);
                checkpointPrepared = true;
                emitSessionManagerTrace(sessionId, "pre-dehydrate checkpoint complete", { trace });
            } catch (err: any) {
                const checkpointError = normalizeError(err);
                emitSessionManagerTrace(
                    sessionId,
                    `pre-dehydrate checkpoint failed error=${checkpointError.message}`,
                    { trace, level: "warn" },
                );
                console.warn(
                    `[SessionManager] pre-dehydrate checkpoint failed for ${sessionId}: ${checkpointError.message}`,
                );
            }
        }

        // Phase 1: Destroy the in-memory session (with retries), sharing one
        // deadline across background-shell cancellation and disconnect attempts
        // (#331, #396). Past the deadline, forget the handle and let any hung
        // disconnect settle in the background so Phase 2 persistence still runs.
        const dehydrateSdkVersion = this.sessionSdkVersions.get(sessionId) ?? "v1";
        const dehydrateModelRouting = this.sessionModelRoutings.get(sessionId);
        const teardownDeadline = Date.now() + WORKSPACE_RELEASE_DEADLINE_MS;
        await this._cancelSessionShells(sessionId, this.sessions.get(sessionId), "a dehydrate", WORKSPACE_RELEASE_DEADLINE_MS);
        for (let attempt = 1; attempt <= DESTROY_MAX_RETRIES; attempt++) {
            const session = this.sessions.get(sessionId);
            if (!session) break; // No in-memory session — nothing to destroy

            emitSessionManagerTrace(sessionId, `destroy attempt ${attempt}/${DESTROY_MAX_RETRIES}`, { trace });
            const disconnecting = Promise.resolve().then(() => session.destroy({ deadline: teardownDeadline }));
            try {
                await withWorkspaceDeadline(disconnecting, "disconnect", Math.max(0, teardownDeadline - Date.now()));
                this._forgetWarmSession(sessionId);
                emitSessionManagerTrace(sessionId, `destroy complete on attempt ${attempt}/${DESTROY_MAX_RETRIES}`, { trace });
                break; // Success
            } catch (err: any) {
                disconnecting.catch(() => {});
                lastDestroyError = normalizeError(err);
                this._forgetWarmSession(sessionId); // Remove broken session from map
                emitSessionManagerTrace(
                    sessionId,
                    `destroy failed on attempt ${attempt}/${DESTROY_MAX_RETRIES} error=${lastDestroyError.message}`,
                    { trace, level: "warn" },
                );

                if (attempt < DESTROY_MAX_RETRIES && Date.now() < teardownDeadline) {
                    // The retry resumes with the stock worker tools and approval handler, outside the identity
                    // wrapper: only a session known to be managed takes it (TEARDOWN-01).
                    if (!(await this._teardownResumeAllowed(sessionId))) {
                        emitSessionManagerTrace(sessionId, "destroy retry skipped: the session is not a known managed session", { trace });
                        break;
                    }
                    // Re-create the session from local files so we can try destroy again.
                    if (fs.existsSync(sessionDir)) {
                        let releaseClient: (() => void) | undefined;
                        let resumeTimedOut = false;
                        const resumeWork = (async () => {
                            const leased = await this._leasedClientForSession(sessionId);
                            if (resumeTimedOut) {
                                leased.release();
                                return null;
                            }
                            releaseClient = leased.release;
                            const client = leased.client;
                            const config = this.sessionConfigs.get(sessionId) ?? {};
                            const retrySdkVersion = dehydrateSdkVersion;
                            const retryTools = prepareToolsForSdkVersion(
                                [...ManagedSession.systemToolDefs({ sdkVersion: retrySdkVersion }), ...ManagedSession.subAgentToolDefs()],
                                retrySdkVersion,
                            );
                            const cachedToken = this.githubToken || undefined;
                            const retryGithub = dehydrateModelRouting?.github ?? {
                                capi: { enabled: true },
                                ...(cachedToken ? { token: cachedToken } : {}),
                            };
                            const copilotSession = await this._resumeCopilotSession(
                                client,
                                sessionId,
                                retrySdkVersion === "v2"
                                    ? {
                                        ...(dehydrateModelRouting?.model ? { model: dehydrateModelRouting.model } : {}),
                                        github: retryGithub,
                                        ...(dehydrateModelRouting?.inference ? { inference: dehydrateModelRouting.inference } : {}),
                                        suppressResumeEvent: true,
                                        tools: { definitions: retryTools },
                                        permissions: { onRequest: approvePermissionForSession },
                                    }
                                    : { tools: retryTools, onPermissionRequest: approvePermissionForSession },
                                retrySdkVersion,
                            );
                            if (resumeTimedOut) {
                                void Promise.resolve().then(() => (copilotSession as any).disconnect()).catch(() => {});
                                return null;
                            }
                            const managed = new ManagedSession(sessionId, copilotSession, config);
                            this._bindRuntimeWatch(managed, client);
                            // The `load_skill` catalog (progressive discovery) — held on the
                            // managed session, NEVER in the CLI's session config. Shared skills
                            // plus this session owner's own private ones.
                            managed.setSkillCatalog(await this._skillCatalogForSession(sessionId));
                            if (this.factStore) {
                                const resumedRow = await this.sessionCatalog?.getSession(sessionId).catch(() => null);
                                if (typeof resumedRow?.lifetimeId === "string") {
                                    managed.updateConfig({ sessionLifetimeId: resumedRow.lifetimeId });
                                }
                                managed.setFactsAccessor(createToolFactsAccessor({
                                    factStore: this.factStore,
                                    durableSessionId: sessionId,
                                    rootSessionId: (resumedRow as any)?.rootSessionId ?? null,
                                    agentId: config.agentIdentity ?? null,
                                    // Fail closed when the identity mode cannot be read. A user tree's facts follow its bound
                                    // identity's declared facts (unresolved: off).
                                    factsDisabled: (config.identityRestricted === true || await this._identityModeOf(sessionId)
                                        .then(mode => mode === null ? !!this.sessionCatalog : mode !== DEFAULT_IDENTITY_MODE, () => true))
                                        && !(await this._identityModeOf(sessionId).then(mode => mode === "user", () => false)
                                            && (await catalogSessionFeatures(this.sessionCatalog as any, sessionId)).facts === "on"),
                                }));
                            }
                            if (resumeTimedOut) {
                                void Promise.resolve().then(() => managed.destroy({ deadline: teardownDeadline })).catch(() => {});
                                return null;
                            }
                            return { managed, client };
                        })();
                        try {
                            const remaining = Math.max(0, teardownDeadline - Date.now());
                            const resumed = await withWorkspaceDeadline(resumeWork, "dehydrate retry resume", remaining);
                            if (!resumed || Date.now() >= teardownDeadline) {
                                if (resumed) void Promise.resolve().then(() => resumed.managed.destroy({ deadline: teardownDeadline })).catch(() => {});
                                break;
                            }
                            this._setWarmSession(sessionId, resumed.managed, resumed.client);
                            // Brief pause before retry, bounded by the shared deadline.
                            const pauseMs = Math.min(500 * attempt, Math.max(0, teardownDeadline - Date.now()));
                            if (pauseMs > 0) await sleep(pauseMs);
                        } catch {
                            resumeTimedOut = true;
                            void resumeWork.then((late) => {
                                if (late) return late.managed.destroy({ deadline: teardownDeadline });
                            }).catch(() => {});
                            // Can't resume or budget expired — fall through.
                            break;
                        } finally {
                            releaseClient?.();
                        }
                    } else {
                        break; // No local files — can't retry
                    }
                } else if (Date.now() >= teardownDeadline) {
                    break;
                }
            }
        }

        // Phase 2: Persist to the session store (always attempt, even if destroy failed)
        if (this.sessionStore) {
            let lastStoreError: Error | undefined;
            let sessionStoreAttemptCount = 0;

            for (let attempt = 1; attempt <= DEHYDRATE_STORE_MAX_RETRIES; attempt++) {
                sessionStoreAttemptCount = attempt;
                try {
                    emitSessionManagerTrace(
                        sessionId,
                        `session-store dehydrate attempt ${attempt}/${DEHYDRATE_STORE_MAX_RETRIES} reason=${reason}`,
                        { trace },
                    );
                    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla LegacyProbe, LegacyStep, LegacyDelete
                    await this.sessionStore.dehydrate(sessionId, { reason });
                    lastStoreError = undefined;
                    emitSessionManagerTrace(
                        sessionId,
                        `session-store dehydrate complete on attempt ${attempt}/${DEHYDRATE_STORE_MAX_RETRIES}`,
                        { trace },
                    );
                    break;
                } catch (storeErr: any) {
                    lastStoreError = normalizeError(storeErr);
                    emitSessionManagerTrace(
                        sessionId,
                        `session-store dehydrate failed on attempt ${attempt}/${DEHYDRATE_STORE_MAX_RETRIES} error=${lastStoreError.message}`,
                        { trace, level: "warn" },
                    );
                    if (attempt < DEHYDRATE_STORE_MAX_RETRIES) {
                        console.warn(
                            `[SessionManager] session-store dehydrate failed for ${sessionId} ` +
                            `(attempt ${attempt}/${DEHYDRATE_STORE_MAX_RETRIES}): ${lastStoreError.message}`,
                        );
                        await sleep(DEHYDRATE_STORE_RETRY_BASE_DELAY_MS * attempt);
                    }
                }
            }

            if (lastStoreError) {
                if (!lastDestroyError && checkpointPrepared && isMissingDehydrateSnapshotError(lastStoreError)) {
                    emitSessionManagerTrace(
                        sessionId,
                        "session-store dehydrate falling back to pre-destroy checkpoint after snapshot-missing error",
                        { trace, level: "warn" },
                    );
                    console.warn(
                        `[SessionManager] session-store dehydrate snapshot missing after destroy for ${sessionId}; ` +
                        `using the pre-destroy checkpoint as the durable fallback.`,
                    );
                    options?.onCheckpointFallback?.();
                    try {
                        await removeLocalSessionDir(this.sessionStateDir, sessionId);
                    } catch {}
                } else {
                    const message = lastDestroyError
                        ? `Session ${sessionId} is not dehydratable (reason=${reason}): ` +
                            `destroy failed (${lastDestroyError.message}), ` +
                            `session-store persistence failed after ${sessionStoreAttemptCount} attempts (${lastStoreError.message}). ` +
                            `Session state may be lost on worker recycle.`
                        : `Session-store persistence failed after ${sessionStoreAttemptCount} attempts ` +
                            `during dehydrate for ${sessionId} (reason=${reason}): ${lastStoreError.message}`;
                    const error = new Error(message);
                    (error as any).sessionStoreAttemptCount = sessionStoreAttemptCount;
                    (error as any).sessionStoreError = lastStoreError.message;
                    (error as any).dehydrateReason = reason;
                    (error as any).sessionId = sessionId;
                    throw error;
                }
            }
        }

        if (lastDestroyError) {
            emitSessionManagerTrace(
                sessionId,
                `destroy exhausted retries but session-store persistence succeeded error=${lastDestroyError.message}`,
                { trace, level: "warn" },
            );
            console.warn(
                `[SessionManager] destroy() failed for ${sessionId} after ${DESTROY_MAX_RETRIES} attempts ` +
                `(${lastDestroyError.message}), but session-store persistence succeeded. Session state is preserved.`
            );
        } else {
            emitSessionManagerTrace(sessionId, `dehydrate complete reason=${reason}`, { trace });
        }
        // L2: the session's state is in the store; what its turns derived here is set again by its next turn.
        this._forgetTurnState(sessionId);
    }

    /**
     * Hydrate session state from the configured session store to local disk.
     * The next getOrCreate() will detect local files and resume.
     */
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla Hydrate, ExtractTear
    async hydrate(sessionId: string, options?: { trace?: SessionTraceWriter; lockHeld?: boolean }): Promise<void> {
        if (!options?.lockHeld) {
            return this._withSessionLock(
                sessionId,
                "hydrate",
                () => this._hydrateUnlocked(sessionId, options),
                { trace: options?.trace },
            );
        }
        return this._hydrateUnlocked(sessionId, options);
    }

    private async _hydrateUnlocked(sessionId: string, options?: { trace?: SessionTraceWriter }): Promise<void> {
        const trace = options?.trace;
        if (this.sessionStore) {
            emitSessionManagerTrace(sessionId, "hydrate start via session store", { trace });
            try {
                await this.sessionStore.hydrate(sessionId);
                emitSessionManagerTrace(sessionId, "hydrate complete via session store", { trace });
            } catch (error: unknown) {
                emitSessionManagerTrace(
                    sessionId,
                    `hydrate failed error=${normalizeError(error).message}`,
                    { trace, level: "warn" },
                );
                throw error;
            }
        }
    }

    /**
     * Return true when the next turn must hydrate state from the session store.
     * This supports abrupt worker loss and direct worker-side dehydration.
     */
    async needsHydration(sessionId: string, options?: { trace?: SessionTraceWriter }): Promise<boolean> {
        const trace = options?.trace;
        if (!this.sessionStore) {
            emitSessionManagerTrace(sessionId, "needsHydration=false session store disabled", { trace });
            return false;
        }
        if (this.sessions.has(sessionId)) {
            emitSessionManagerTrace(sessionId, "needsHydration=false session is still warm in memory", { trace });
            return false;
        }

        const sessionDir = path.join(this.sessionStateDir, sessionId);
        if (fs.existsSync(sessionDir)) {
            emitSessionManagerTrace(sessionId, "needsHydration=false local session directory already exists", { trace });
            return false;
        }

        try {
            const storedExists = await this.sessionStore.exists(sessionId);
            emitSessionManagerTrace(sessionId, `needsHydration result=${storedExists}`, { trace });
            return storedExists;
        } catch (error: unknown) {
            emitSessionManagerTrace(
                sessionId,
                `needsHydration probe failed error=${normalizeError(error).message}`,
                { trace, level: "warn" },
            );
            return false;
        }
    }

    /**
     * Destroy a session and remove from tracking.
     */
    /**
     * Session workspaces: the session leaves this worker (docs/proposals/
     * session-workspaces.md, section 4.5). For a workspace session held in
     * memory here: cancel its shells and agent tasks, disconnect, and tell
     * the provider. Without an in-memory copy there is nothing to cancel,
     * and the provider is not called; it learns about a dead holder at the
     * next ensureAttached. Never throws.
     */
    async releaseWorkspace(
        sessionId: string,
        opts: {
            reason: string; workerNodeId: string; revision?: number; turnIndex?: number; rootSessionId?: string; lockHeld?: boolean;
            releaseTimeoutMs?: number; affinityKey?: string;
            /** How long the task cancel and the disconnect may take together. Default WORKSPACE_RELEASE_DEADLINE_MS. */
            deadlineMs?: number;
            /** Folders not to release: the next turn keeps them attached (section 4.10). */
            keep?: Array<{ root: string; folder?: string }>;
        },
    ): Promise<{ released: boolean; cancelled: number; detail?: string }> {
        if (!opts.lockHeld) {
            return this._withSessionLock(sessionId, "releaseWorkspace", () => this.releaseWorkspace(sessionId, { ...opts, lockHeld: true }));
        }
        const managed = this.sessions.get(sessionId);
        const workspace = managed?.getWorkspaceState().workspace;
        // Everything attached here: what the manager holds, and the handle's
        // own attach. A dropped handle's folders are still held.
        const held = this._heldWithHandle(sessionId, managed);
        if (!opts.keep?.length && this.managedAdoptionSnapshotSessions.delete(sessionId)) {
            removeManagedAdoptionSnapshot(os.tmpdir(), sessionId, undefined, this.managedAdoptionWorkerTag);
        }
        if (held.length === 0 && (!managed || !workspace)) {
            return { released: false, cancelled: 0, detail: managed ? "no workspace" : "not in memory on this worker" };
        }
        const attach = managed?.getWorkspaceState().attach;
        // The orchestration stops waiting for a release after 10 s and moves
        // the session on. If the next turn then ran here, under the new
        // affinity key, a release that arrives late must not undo that
        // turn's attach: its shells and its lease (review F7).
        if (managed && opts.affinityKey && attach?.affinityKey && attach.affinityKey !== opts.affinityKey
            && typeof opts.turnIndex === "number" && typeof attach.turnIndex === "number"
            && attach.turnIndex >= opts.turnIndex) {
            return { released: false, cancelled: 0, detail: `a newer turn (${attach.turnIndex}) holds the workspace here` };
        }
        let cancelled = 0;
        let detail: string | undefined;
        if (managed) {
            // One deadline over the cancel and the disconnect: a CLI frozen by a
            // hung mount never answers, and the caller holds the session lock
            // (review R9). The handle is dropped either way. The wait is armed
            // before the work starts: once the runtime has exited, the shell
            // kill runs synchronously, on the same deadline (review C12-1).
            try {
                const deadlineMs = opts.deadlineMs ?? WORKSPACE_RELEASE_DEADLINE_MS;
                const deadline = Date.now() + deadlineMs;
                await withWorkspaceDeadline(Promise.resolve().then(async () => {
                    const outcome = await this._endSessionShells(sessionId, managed,
                        () => managed.cancelBackgroundTasks({ deadline }), deadline);
                    cancelled = outcome.cancelled;
                    if ("error" in outcome) {
                        // The cancel gives up at the deadline itself (review 377 SF-6).
                        detail = Date.now() >= deadline
                            ? `task cancel did not finish within ${deadlineMs} ms`
                            : `task cancel: ${normalizeError(outcome.error).message}`;
                    }
                    try { await managed.destroy({ deadline }); } catch { /* the handle is dropped either way */ }
                }), "task cancel and disconnect", deadlineMs);
            } catch (error: unknown) {
                detail = [detail, normalizeError(error).message].filter(Boolean).join("; ");
            }
            this._forgetWarmSession(sessionId);
        }
        // The provider gets one folder per call: the working folder and each
        // extra folder held here, except those the next turn keeps.
        const keep = opts.keep ?? [];
        const release = held.filter((folder) => !keep.some((one) => sameFolder(one, folder)));
        const failures = await this._releaseFolders(sessionId, release, opts);
        detail = [detail, ...failures].filter(Boolean).join("; ") || undefined;
        emitSessionManagerTrace(sessionId, `workspace released (${opts.reason}): cancelled ${cancelled} task(s), ${release.length} folder(s)${detail ? `; ${detail}` : ""}`);
        return { released: true, cancelled, ...(detail ? { detail } : {}) };
    }

    /**
     * Session workspaces (section 4.10): release some held folders only, such
     * as extra folders a session removed or moved while it keeps its working
     * folder. The CLI handle and its shells stay. Best effort.
     */
    async releaseWorkspaceFolders(
        sessionId: string,
        folders: HeldWorkspaceFolder[],
        opts: { reason: string; workerNodeId: string; releaseTimeoutMs?: number },
    ): Promise<void> {
        if (folders.length === 0) return;
        const failures = await this._releaseFolders(sessionId, folders, opts);
        emitSessionManagerTrace(sessionId, `folders released (${opts.reason}): ${folders.map((folder) => folder.attachment ?? "working folder").join(", ")}${failures.length ? `; ${failures.join("; ")}` : ""}`);
    }

    /** Session workspaces: tell the provider, one call per folder, and stop holding them. Returns the failures. */
    private async _releaseFolders(
        sessionId: string,
        folders: HeldWorkspaceFolder[],
        opts: { reason: string; workerNodeId: string; revision?: number; turnIndex?: number; rootSessionId?: string; releaseTimeoutMs?: number },
    ): Promise<string[]> {
        this._unholdWorkspaceFolders(sessionId, folders);
        const provider = this.workspaceProvider;
        if (!provider?.release || folders.length === 0) return [];
        const failures = await Promise.all(folders.map(async (folder) => {
            const request = folderReleaseRequest(sessionId, folder, opts);
            try {
                await Promise.race([
                    Promise.resolve().then(() => provider.release!(request)),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("provider release timed out")), opts.releaseTimeoutMs ?? 5_000).unref?.()),
                ]);
                return undefined;
            } catch (error: unknown) {
                return `provider release${folder.attachment ? ` of extra folder ${folder.attachment}` : ""}: ${normalizeError(error).message}`;
            }
        }));
        return failures.filter((failure): failure is string => Boolean(failure));
    }

    /**
     * Session workspaces (section 4.10): the folders attached on this worker
     * for a session and not released yet. Kept here, not on the CLI handle,
     * so a dropped or rebuilt handle does not lose them.
     */
    private workspaceHeld = new Map<string, Map<string, HeldWorkspaceFolder>>();

    /** Session workspaces: note folders attached on this worker (by a turn, the agent's tool, or a held turn). */
    holdWorkspaceFolders(sessionId: string, folders: HeldWorkspaceFolder[]): void {
        if (folders.length === 0) return;
        let held = this.workspaceHeld.get(sessionId);
        if (!held) {
            held = new Map();
            this.workspaceHeld.set(sessionId, held);
        }
        for (const folder of folders) held.set(heldKey(folder), { ...folder });
    }

    /**
     * Session workspaces: folders a workspace check attached (the agent's
     * tool, or a change from outside the session). When the session is on
     * this worker (a handle or held folders here), they are held and released
     * later, like the turn's own. A release at once could drop a live lease
     * entry: the reference provider leases per clone, so a folder beside the
     * working folder shares its entry. Otherwise nothing of this session is
     * attached here, so they are released at once (reason set_check).
     */
    async settleCheckAttaches(sessionId: string, folders: HeldWorkspaceFolder[], opts: { workerNodeId: string }): Promise<"held" | "released"> {
        if (this.sessions.has(sessionId) || this.workspaceHeld.has(sessionId)) {
            this.holdWorkspaceFolders(sessionId, folders);
            return "held";
        }
        await this.releaseWorkspaceFolders(sessionId, folders, { reason: "set_check", workerNodeId: opts.workerNodeId });
        return "released";
    }

    /**
     * Session workspaces: the working folder the session's warm handle on
     * this worker attached at its last turn, if any: the path, the revision
     * that turn ran under, and whether it was the person's own folder.
     */
    getWorkspaceAttach(sessionId: string): { path: string; revision?: number; homeIsWorkingFolder: boolean } | undefined {
        const attach = this.sessions.get(sessionId)?.getWorkspaceState().attach;
        if (!attach) return undefined;
        return {
            path: attach.path,
            ...(attach.revision !== undefined ? { revision: attach.revision } : {}),
            homeIsWorkingFolder: attach.homeIsWorkingFolder === true,
        };
    }

    /** Session workspaces: the folders held on this worker for a session. */
    heldWorkspaceFolders(sessionId: string): HeldWorkspaceFolder[] {
        return [...(this.workspaceHeld.get(sessionId)?.values() ?? [])].map((folder) => ({ ...folder }));
    }

    private _unholdWorkspaceFolders(sessionId: string, folders: Array<{ root: string; folder?: string }>): void {
        const held = this.workspaceHeld.get(sessionId);
        if (!held) return;
        for (const folder of folders) held.delete(heldKey(folder));
        if (held.size === 0) this.workspaceHeld.delete(sessionId);
    }

    /** What is held for a session plus the handle's own attach, each folder once. */
    private _heldWithHandle(sessionId: string, managed: ManagedSession | undefined): HeldWorkspaceFolder[] {
        const all = new Map<string, HeldWorkspaceFolder>();
        for (const folder of managed ? attachedWorkspaceFolders(managed.getWorkspaceState()) : []) all.set(heldKey(folder), folder);
        for (const folder of this.heldWorkspaceFolders(sessionId)) all.set(heldKey(folder), folder);
        return [...all.values()];
    }

    /** Session workspaces: release every idle workspace session held here (graceful shutdown). Busy sessions are skipped, and so are sessions whose cut turn runs again (markTurnCut). */
    async releaseIdleWorkspaces(opts: { reason: string; workerNodeId: string; deadlineMs?: number }): Promise<number> {
        // In parallel: one frozen CLI must not stop the others (review R9).
        // Each release has its own deadline, so this ends within about one.
        const ids = new Set<string>([
            ...[...this.sessions].filter(([, managed]) => Boolean(managed.getWorkspaceState().workspace)).map(([sessionId]) => sessionId),
            ...this.workspaceHeld.keys(),
        ]);
        const results = await Promise.all([...ids]
            .filter((sessionId) => !this.sessionLocks.has(sessionId) && !this._drainKeepsCut(sessionId))
            .map((sessionId) => this.releaseWorkspace(sessionId, opts).catch(() => null)));
        return results.filter((result) => result?.released).length;
    }

    async destroySession(sessionId: string, options?: { lockHeld?: boolean }): Promise<void> {
        if (this.managedAdoptionSnapshotSessions.delete(sessionId)) {
            removeManagedAdoptionSnapshot(os.tmpdir(), sessionId, undefined, this.managedAdoptionWorkerTag);
        }
        if (!options?.lockHeld) {
            return this._withSessionLock(sessionId, "destroySession", () => this.destroySession(sessionId, { lockHeld: true }));
        }
        try {
            const existing = this.sessions.get(sessionId);
            // Tool shells outlive disconnect() and the runtime (#331); share one deadline across cancel and disconnect (#396).
            if (existing) {
                await this._cancelAndDisconnect(sessionId, existing, "a destroy", WORKSPACE_RELEASE_DEADLINE_MS, {
                    rethrowDisconnectError: true,
                });
            }
        } finally {
            this._forgetWarmSession(sessionId);
            this.sessionApplicationTools.delete(sessionId);
            this.sessionToolBindings.delete(sessionId);
            this.clientSessionConfigs.delete(sessionId);
            this._forgetTurnState(sessionId);
            // A destroyed session's STDIO server processes are reaped before the destroy completes.
            await this.mcpHostTeardowns.get(sessionId);
            // Review SF-1 (#382): the session has ended (a terminal complete, cancel or delete); a cut mark set by its
            // last attempt has nothing left to protect. Cleared after the cleanup above.
            this.clearTurnCut(sessionId);
        }
    }

    /**
     * Review L2 (per-session memory on TEST): what the worker derived for a session's turns: its saved turn config (it
     * held the turn's closures), its prompt-section digests and its cached "owns no Workflow". Forgotten when the worker
     * lets the session go (its end, eviction, dehydrate); the next turn on this worker sets them again, as a turn on
     * another worker would (a first prompt-sections event, one owns-check while Workflows are off). The in-process
     * client's own config and tools are kept (clientSessionConfigs, sessionApplicationTools) until the session ends.
     */
    private _forgetTurnState(sessionId: string): void {
        this.sessionIdentityModes.delete(sessionId);
        this.toolCallerIdentities.delete(sessionId);
        this.mcpCallerIdentities.delete(sessionId);
        this.sessions.get(sessionId)?.closeWorkflowTools();
        this.workflowBindingRecords.delete(sessionId);
        this.workflowSnapshots.delete(sessionId);
        this.sessionConfigs.delete(sessionId);
        this.promptSectionDigests.delete(sessionId);
        this.workflowContextOwnsNone.delete(sessionId);
    }

    /**
     * Drop the warm in-memory session handle without deleting any persisted
     * local/session-store state. Used when the underlying Copilot session
     * becomes invalid and we want the next getOrCreate() to resume/hydrate it.
     *
     * `destroyDeadlineMs` bounds the shell cancel and the wait for the
     * handle's disconnect together: past it the handle is forgotten anyway
     * and its disconnect settles in the background (issue 329: its runtime
     * connection is gone).
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunDead
    async invalidateWarmSession(sessionId: string, options?: { lockHeld?: boolean; destroyDeadlineMs?: number;
        /** Only that handle, and only while its newest run is `run` (no later turn ran on it). */
        onlyRun?: { session: ManagedSession; run: number } }): Promise<void> {
        if (!options?.lockHeld) {
            return this._withSessionLock(sessionId, "invalidateWarmSession", () => this.invalidateWarmSession(sessionId, { ...options, lockHeld: true }));
        }
        const session = this.sessions.get(sessionId);
        if (!session) return;
        if (options?.onlyRun && (session !== options.onlyRun.session || session.getRunGeneration() !== options.onlyRun.run)) return;
        // Review RT-F1-L1: an invalidated handle is forgotten whatever fails on the way, so it is never reused.
        try {
            // A runtime that is gone answers the cancel at once ("Session is disconnected"); the deadline bounds the rest.
            // One deadline covers the cancel and the disconnect together (review 377 C-4).
            const deadlineMs = options?.destroyDeadlineMs;
            await this._cancelAndDisconnect(
                sessionId,
                session,
                "an invalidation",
                deadlineMs && deadlineMs > 0 ? deadlineMs : WORKSPACE_RELEASE_DEADLINE_MS,
            );
        } finally {
            this._forgetWarmSession(sessionId);
        }
    }

    /**
     * Fully reset a session's live and persisted Copilot state.
     * Used when the stored transcript/session state becomes unusable and the
     * runtime must recreate a fresh Copilot session for lossy replay.
     */
    async resetSessionState(sessionId: string, options?: { lockHeld?: boolean }): Promise<void> {
        if (!options?.lockHeld) {
            return this._withSessionLock(sessionId, "resetSessionState", () => this._resetSessionState(sessionId));
        }
        await this._resetSessionState(sessionId);
    }

    /**
     * Checkpoint session state without destroying the session or
     * releasing affinity. Used for crash resilience — session stays warm.
     */
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla LegacyProbe, LegacyStep
    async checkpoint(sessionId: string, options?: { lockHeld?: boolean }): Promise<{ unpublished: string } | void> {
        if (!options?.lockHeld) {
            return this._withSessionLock(sessionId, "checkpoint", () => this.checkpoint(sessionId, { lockHeld: true }));
        }
        if (this.sessionStore) {
            // Reviews M1 (#376) and MF-1/MF-2 (#382): a checkpoint of files that hold an uncommitted or cut turn is not
            // written; the store keeps its last commit.
            const publishBlocker = this._legacyPublishBlocker(sessionId);
            if (publishBlocker) {
                emitSessionManagerTrace(sessionId, `checkpoint did not publish (${publishBlocker}): the local files hold an uncommitted turn`, { level: "warn" });
                return { unpublished: publishBlocker };
            }
            await this.sessionStore.checkpoint(sessionId);
        }
    }

    /** List all in-memory session IDs on this node. */
    activeSessionIds(): string[] {
        return [...this.sessions.keys()];
    }

    /** A worker start (E1-R4): workflow tools are available again, to openings made from now on. */
    startWorkflowTools(): void {
        this.workflowToolsClosing = false;
        // E1b-R3: a barrier raised in an earlier generation, with none of its work still running, is lifted; that
        // generation's clients were stopped with it.
        for (const [sessionId, causes] of [...this.workflowExecutorFailures]) {
            for (const cause of [...causes]) {
                if (cause.lease.generation < this.workflowToolGeneration && cause.lease.pending === 0) {
                    causes.delete(cause);
                    emitSessionManagerTrace(sessionId, `workflow tools recovered at a worker start: ${cause.error.message}`);
                }
            }
            if (causes.size === 0) this.workflowExecutorFailures.delete(sessionId);
        }
    }

    /**
     * How many times this manager's final shutdown has begun. runTurn reads it when its attempt starts and again when
     * the model run returns: a different count means the run returned during a shutdown, so its result is not saved.
     */
    shutdownCount(): number {
        return this.shutdownsBegun;
    }

    /** A start of the worker: a new runtime generation, which is not draining and has no cut turn. */
    startGeneration(): void {
        this.generation += 1;
        // Older generations' markers no longer apply; an old attempt cannot add one (markTurnCut).
        this.cutTurns.clear();
    }

    /** The current runtime generation; a runTurn attempt reads it when it starts. */
    currentGeneration(): number {
        return this.generation;
    }

    /** The worker's drain (stop or graceful shutdown) has begun: the runtime may now cancel the running turns of this generation. */
    beginDrain(): void {
        this.drainingGeneration = this.generation;
    }

    /**
     * Whether the drain of `generation` has begun, whenever the attempt started: a cancellation of its turns is then a cut.
     * A retired generation stays draining, so a later start or drain never makes an old attempt look uncancelled.
     */
    isDraining(generation: number): boolean {
        return generation <= this.drainingGeneration || generation < this.generation;
    }

    /**
     * A turn of this session was cut, by a shutdown or drain or by a lost activity lock, and runs again. No legacy
     * path publishes the cut attempt's local files while the mark is set (_legacyPublishBlocker). During this worker's
     * drain the session's workspace stays held and the session is not evicted, so the next worker sees this one as a
     * dead holder (_drainKeepsCut), except that an eviction the sweep admitted before the drain began may still finish.
     * On a live worker the eviction sweep reclaims it like any idle session: it releases
     * the workspace, drops the handle, deletes the dir unpublished and only then clears the mark (review MF-1). A
     * terminal destroy clears it too. A late attempt of an older generation changes nothing in this one.
     */
    markTurnCut(sessionId: string, generation: number): void {
        if (generation === this.generation) this.cutTurns.set(sessionId, generation);
    }

    /**
     * A later runTurn attempt of the session here resolved it from the store (or, without the lifecycle protocol,
     * started), its commit published, the sweep reclaimed it or the session ended: an earlier attempt's cut mark is
     * done. A cut of a later attempt marks it again.
     */
    clearTurnCut(sessionId: string): void {
        this.cutTurns.delete(sessionId);
    }

    /** The turn is saved. A note that its sandbox was restarted is now in the conversation for good. Never throws: else the note comes twice. */
    async sandboxRestartNoteSaved(sessionId: string): Promise<void> {
        await this.toolsSandboxDispatcher?.restartNoteSaved(sessionId)
            .catch((err: any) => console.warn(`[SessionManager] ${sessionId}: the note about a restarted sandbox comes again: ${err?.message ?? err}`));
    }

    private isTurnCut(sessionId: string): boolean {
        return this.cutTurns.get(sessionId) === this.generation;
    }

    /**
     * A cut session that this worker's drain keeps (review MF-1): not evicted, its workspace not cleanly released, so
     * the next worker sees this one as a dead holder. It is checked when the sweep admits a session (under its lock), so
     * an eviction admitted before the drain began is not stopped. On a live worker nothing keeps it.
     */
    private _drainKeepsCut(sessionId: string): boolean {
        if (!this.isDraining(this.generation) || !this.isTurnCut(sessionId)) return false;
        emitSessionManagerTrace(sessionId, "not released here: its turn was cut and runs again, and this worker is draining");
        return true;
    }

    /** Final worker cleanup, after the durable runtime has drained. */
    async shutdown(): Promise<void> {
        // First, before anything below can end a running model turn: CopilotClient.stop aborts each session before it
        // detaches (SDK 1.0.34), and the aborted run then returns as if the turn had finished. runTurn saves no such run.
        this.shutdownsBegun += 1;
        // An opening, waiting or setting up, takes nothing after this (M-08, E1-R4). The open executors are closed as this
        // generation's, so their teardowns still release their folders; then a new generation begins (E1b-R1), and any
        // work of this one that ends later touches only its own handles.
        this.workflowToolsClosing = true;
        const cleanup = await Promise.allSettled([...this.workflowExecutors]
            .map(executor => withWorkspaceDeadline(executor.close(), "workflow cleanup")));
        for (const result of cleanup) {
            if (result.status === "rejected") {
                console.warn(`[SessionManager] Workflow cleanup failed; stopping its Copilot client: ${normalizeError(result.reason).message}`);
            }
        }
        this.workflowToolGeneration += 1;
        for (const share of this.workflowToolShares.values()) share.drained?.();
        this.workflowToolShares.clear();
        // The HTTP MCP gate stops answering; every STDIO host this manager owns is terminated and reaped.
        const gate = this.mcpHttpGate; this.mcpHttpGate = null;
        const hostRegistry = this.stdioHosts; this.stdioHosts = null;
        await Promise.allSettled([gate?.closeAll(), hostRegistry?.closeAll()]);
        // An earlier generation's teardowns never hold back a later generation's shares.
        this.workflowToolTeardowns.clear();
        this.unsubscribeFeatureFlags?.();
        this.unsubscribeFeatureFlags = null;
        // CopilotClient.stop owns session detachment. Detaching each session
        // first can hang forever in the SDK's unbounded session.detach RPC.
        // Snapshot and release this pool before awaiting: late SDK cleanup
        // must never clear clients/configuration installed by a later start.
        const clients = [...new Set(this.clients.values())];
        this.clients.clear();
        this.clientStarts = new WeakMap();
        // Idle stop (#331): no timer outlives this pool; a stop pass already
        // running is awaited below with the rest.
        for (const timer of this.clientIdleTimers.values()) clearTimeout(timer);
        this.clientIdleTimers.clear();
        this.idleDueClients.clear();
        const warmClients = new Map(this.warmSessionClients);
        this.warmSessionClients.clear();
        this.clientLeases.clear();
        const retiring = this.clientRetirement;
        const warmSessions = [...this.sessions];
        for (const [, managed] of warmSessions) this.shutdownHandles.add(managed);
        for (const session of this.sessions.values()) session.closeWorkflowTools();
        this.sessions.clear();
        this.workflowParentAgentTools.clear();
        this.sessionAgentCopies.clear();
        this.sessionBindingFingerprints.clear();
        this.sessionApplicationTools.clear();
        this.sessionToolBindings.clear();
        this.sessionConfigs.clear();
        this.clientSessionConfigs.clear();
        this.workflowBindingRecords.clear();
        this.workflowSnapshots.clear();
        this.promptSectionDigests.clear();
        this.sessionClientKeys.clear();
        this.sessionSdkVersions.clear();
        this.sessionModelRoutings.clear();
        // Tool shells run in their own session and outlive client.stop() (#331). A cancel here would end a running
        // turn's tool call before the stop does, and its model run would go on to another step (M3b). So shutdown
        // only lists each warm session's shells here, with one short deadline, and kills them after the stop.
        // Each client runs its own list, stop and kill, so one stuck or slow stop never delays the kills of another
        // client's shells (review 377 SF-7); every stop has the same deadline. A session not bound to a client of
        // this pool is listed before any stop and killed after all of them, as before. This is final cleanup only,
        // not the individual-session eviction path.
        const sessionsOf = new Map<CopilotClient | undefined, Array<[string, ManagedSession]>>();
        for (const [sessionId, managed] of warmSessions) {
            const bound = warmClients.get(sessionId);
            const owner = bound && clients.includes(bound) ? bound : undefined;
            sessionsOf.set(owner, [...(sessionsOf.get(owner) ?? []), [sessionId, managed]]);
        }
        // Issue 385 (review C10-1, C11-1): each handle hears which shells its shutdown kill tries, and how they were bound,
        // so an exit heard during the stop leaves that kill only the shells it covers, and kills any other as far as
        // the table can be read.
        const listShells = (own: Array<[string, ManagedSession]>) => Promise.all(own.map(async ([sessionId, managed]) => {
            const shells = await this._listSessionShells(sessionId, managed, "a worker shutdown", SHUTDOWN_TASK_CANCEL_DEADLINE_MS);
            if (typeof managed.shutdownListedShells === "function") managed.shutdownListedShells(shells);
            return shells;
        }));
        const killShells = (own: Array<[string, ManagedSession]>, shells: ListedShell[][]) => own.forEach(([sessionId, managed], index) => {
            // Issue 385 (review C4-1): an exit heard during the stop may have killed a listed shell and kept the processes
            // below it that it could not signal. The shell is gone now, so only those kept identities reach them.
            const kept = typeof managed.listedShells === "function" ? managed.listedShells() : [];
            const ended = killListedShells(withKeptPending(shells[index], kept), { host: managed.processHost });
            if (ended > 0) emitSessionManagerTrace(sessionId, `ended ${ended} background shell(s) after a worker shutdown`);
            // This was the handle's last kill: an exit heard later kills what it can read, without waiting for another.
            if (typeof managed.closeShellListing === "function") managed.closeShellListing({ killLeft: false });
        });
        const unbound = sessionsOf.get(undefined) ?? [];
        const unboundShells = listShells(unbound);
        const stops = clients.map(async (client) => {
            const own = sessionsOf.get(client) ?? [];
            const [shells] = await Promise.all([listShells(own), unboundShells]);
            await this._stopClient(client);
            killShells(own, shells);
        });
        const unboundKill = (async () => {
            const shells = await unboundShells;
            await Promise.all(stops);
            killShells(unbound, shells);
        })();
        await Promise.all([...stops, unboundKill, retiring]);
    }

    /**
     * What a Workflow this parent session starts inherits: the parent's native tool catalog (less its excluded tools),
     * its capability selections and their source revisions, its owner and its bound agent's fingerprint. Script and agent
     * nodes use only these tools, rechecked against the parent before every call (authorizeWorkflowTools).
     */
    async captureWorkflowWorkspace(parentSessionId: string): Promise<import("./types.js").WorkflowWorkspace> {
        const config = this.workflowParentConfigs.get(parentSessionId);
        if (!config) throw workflowParentContextUnavailable();
        return workflowWorkspaceSnapshot(config.workspace ?? null,
            config.resolvedWorkspaceDefaults !== undefined ? config.resolvedWorkspaceDefaults : config.workspaceDefaults ?? null,
            config.workingDirectory);
    }

    async captureWorkflowToolBinding(parentSessionId: string, forSpawn = false,
        captured?: SpawnToolAuthority): Promise<WorkflowToolBinding> {
        const managed = this.usableWarmSession(parentSessionId);
        const config = this.workflowParentConfigs.get(parentSessionId);
        const fullConfig = this.sessionConfigs.get(parentSessionId);
        if (!managed || !config || !this.sessionCatalog) throw workflowParentContextUnavailable();
        if (!forSpawn && (fullConfig?.hooks || (fullConfig && "onPermissionRequest" in fullConfig))) {
            throw new Error("This parent's in-memory tool policy cannot be delegated durably.");
        }
        if (!forSpawn && (this.sessionApplicationTools.get(parentSessionId)?.length
            || readWorkflowToolBinding(fullConfig?.toolGrant)?.inMemory?.tools.length)) {
            throw new Error("In-memory application tools must be registered before they can be delegated to a workflow.");
        }
        const parent = captured ? captured.parent : await this.sessionCatalog.getSession(parentSessionId);
        const owner = captured ? captured.owner : await resolveEffectiveSpawnOwner(id => this.sessionCatalog!.getSession(id), parentSessionId);
        if (!parent || parent.deletedAt || (!forSpawn && parent.isSystem) || !owner) throw new Error(forSpawn
            ? "Tool delegation requires an owned, available parent."
            : "Workflow tool delegation requires an owned, non-system parent.");
        const cli = managed.getWorkflowToolSession();
        await cli.rpc.tools.initializeAndValidate();
        const metadata = await cli.rpc.tools.getCurrentMetadata();
        if (!metadata.tools) throw new Error("The parent's Copilot tool catalog is not initialized.");
        const excludedTools = [...(config.excludedTools ?? [])];
        const admitted = captureWorkflowTools(metadata.tools, excludedTools).filter(tool => !fullConfig?.workflowToolLimit
            || workflowToolAliases(tool).some(name => fullConfig.workflowToolLimit!.includes(name)
                || fullConfig.workflowToolLimit!.includes(`custom:${name}`)));
        const tools = forSpawn ? admitted.map(({ schema: _schema, contractHash: _hash, descriptionHash: _description, ...grant }) => grant) : admitted;
        const parentAgentTools = this.workflowParentAgentTools.get(parentSessionId);
        const parentGrant = parentAgentTools ? await this.readWorkflowAgentBinding(parentSessionId, parentAgentTools)
            : readWorkflowToolBinding(fullConfig?.toolGrant);
        const capabilities = parentGrant ? parentGrant.capabilities : this.sessionCatalog.getSessionCapabilities
            ? await this.sessionCatalog.getSessionCapabilities(parentSessionId)
            : { revision: 0, selections: [] };
        const parentSnapshot = parentGrant ? await this.authorizeWorkflowTools(parentAgentTools?.workflowSessionId ?? parentSessionId,
            parentGrant, undefined, true, !parentAgentTools) : null;
        const inheritedMemory = parentGrant?.inMemory;
        const ownMemoryTools = this.sessionApplicationTools.get(parentSessionId) ?? [];
        const ownConfig = this.clientSessionConfigs.get(parentSessionId);
        const ownPolicy = hasInMemoryPolicy(ownConfig);
        const inMemory = forSpawn ? inheritedMemory ?? (ownMemoryTools.length || ownPolicy ? {
            ancestorSessionId: parentSessionId,
            tools: tools.filter(tool => ownMemoryTools.some(candidate => candidate.name === tool.name)),
            ...(ownPolicy ? { policy: true as const, policyComponents: {
                permission: hasInMemoryPermission(ownConfig),
                hooks: Object.entries(ownConfig?.hooks ?? {}).filter(([, hook]) => typeof hook === "function")
                    .map(([name]) => name).sort(),
            } } : {}),
        } : undefined) : undefined;
        const memorySource = inMemory ? this.inMemoryCapabilitySource({ owner, inMemory }) : null;
        const sources = [...(parentSnapshot?.sources ?? this.workerDefaults.getCapabilitySources?.() ?? []),
            ...(memorySource ? [memorySource] : [])]
            .filter(source => visibleCapabilitySource(source, owner));
        const sourceRevisions = Object.fromEntries(sources.filter(source =>
            source.packageId === config.boundAgentPackageId
            || capabilities.selections.some(selection => selection.sourceId === source.id)
            || tools.some(tool => source.tools.has(tool.name)
                || Boolean(tool.mcpServerName && source.mcpServers[tool.mcpServerName])))
            .map(source => [source.id, source.revision]));
        const parentManagedCtx = this.sessionManagedContexts.get(parentSessionId);
        const binding: WorkflowToolBinding = {
            policy: WORKFLOW_TOOL_POLICY, parentSessionId, owner,
            config: structuredClone(config), capabilities: structuredClone(capabilities), tools, sourceRevisions,
            excludedTools,
            boundAgentFingerprint: this.workflowAgentFingerprint(config, owner),
            agentStepTools: "selections",
            ...(parentManagedCtx && parentManagedCtx.binding.kind !== "null" ? {
                toolsSandbox: {
                    kind: parentManagedCtx.binding.kind,
                    supportsScripts: parentManagedCtx.routingTable.supportsManagedScripts,
                },
            } : (parent.toolsSandboxKind === "null" ? {
                toolsSandbox: {
                    kind: "null" as const,
                    supportsScripts: false,
                },
            } : {})),
            ...(inMemory ? { inMemory, toolSources: Object.fromEntries(inMemory.tools.map(tool =>
                [tool.name, memorySource!.id])) } : {}),
        };
        const snapshot = await this.workerDefaults.getWorkflowCapabilitySnapshot?.(binding, undefined, false);
        if (snapshot) {
            const pinned = new Set(snapshot.pins.map(pin => pin.packageId));
            binding.sourceRevisions = Object.fromEntries(Object.entries(binding.sourceRevisions)
                .filter(([id]) => id.startsWith("static:") || pinned.has(id)));
            binding.packagePins = snapshot.labels.packagePins;
            binding.toolSources = snapshot.labels.toolSources;
        }
        return binding;
    }

    private async readSpawnToolAuthority(parentSessionId: string): Promise<SpawnToolAuthority> {
        const parent = await this.sessionCatalog?.getSession(parentSessionId);
        const owner = this.sessionCatalog ? await resolveEffectiveSpawnOwner(id =>
            id === parentSessionId ? Promise.resolve(parent) : this.sessionCatalog!.getSession(id), parentSessionId) : null;
        return { parent, owner };
    }

    /**
     * A root-only agent runs only as a top-level session: its catalog row must exist and name no parent, and it must not be a
     * Workflow agent node. Checked at every bind (create, warm resume, cold replay), before any model session or relay.
     */
    private async _checkRootOnlyPlacement(sessionId: string, copy: AgentCopyEntry | null | undefined,
        config: { boundAgentName?: string; workflowAgentChild?: boolean }, row: { parentSessionId?: string | null } | null): Promise<void> {
        if (copy?.rootOnly !== true) return;
        const why = (config as any).workflowAgentChild === true ? "a Workflow agent node"
            : !row ? "a session whose place in its tree cannot be read"
            : row.parentSessionId ? "a sub-agent" : null;
        if (!why) return;
        // No reusable handle may keep this copy's grants.
        await this.dropWarmSession(sessionId);
        this.sessionAgentCopies.delete(sessionId);
        throw new AgentPlacementError(`The agent ${config.boundAgentName ?? ""} runs only as a top-level session, not as ${why}.`);
    }

    /**
     * The refusal for starting `name` in an owner-bound tree, or null when the worker finds that copy eligible. Every path
     * (portal create, named spawn, bind) uses this one check and this one error.
     */
    private _runAsMeAgentRefusal(name: string, packageId: string | null, identityId: string | null, shown = name): IdentitySessionError | null {
        const check = this.workerDefaults.runAsMeAgentEligibility;
        const result = check ? check({ name, packageId, ...(identityId ? { identityId } : {}) }) : null;
        if (result?.eligible) return null;
        const why = !check ? "This worker cannot check which agents this identity may use."
            : !result ? `This worker does not have the agent ${shown}.`
            : runAsMeBlockerSummary(result.blockers);
        return new IdentitySessionError(`This identity is not available for ${shown}. ${why}`, IDENTITY_SESSION_DENIED, 400);
    }

    /**
     * The refusal for an agent in a session of any identity: an agent that depends on a tool which does not work with the
     * session's identity cannot be used by it. An identity whose policy says agents: "eligible" must be found eligible; for
     * any other one only a tool or server that leaves it out refuses. With one identity registered there is nothing to check.
     */
    private async _agentIdentityRefusal(sessionId: string, policy: IdentitySessionPolicy, name: string, packageId: string | null, shown = name): Promise<IdentitySessionError | null> {
        const strict = policy.agents === "eligible";
        if (!strict) {
            try { if (identityRegistry().ids().length < 2) return null; } catch { return null; }
        }
        const identityId = await this._boundIdentityId(sessionId);
        if (strict) return this._runAsMeAgentRefusal(name, packageId, identityId, shown);
        if (!identityId || this.workerDefaults.runAsMeAgentEligibility?.({ name, packageId, identityId })?.eligible !== false) return null;
        return this._runAsMeAgentRefusal(name, packageId, identityId, shown);
    }

    /**
     * The registered identity this session is bound to, for a check of that exact identity. Null when it cannot
     * be read or does not resolve: the check then uses the combined answer of all owner-bound identities, which is never wider.
     */
    private async _boundIdentityId(sessionId: string): Promise<string | null> {
        try {
            const stored = await this.sessionCatalog?.getSessionIdentity?.(sessionId);
            const id = stored ? resolveSessionIdentityId(stored.identity ?? null, stored.mode, storedIdentityBinding(stored)) : null;
            return id && identityRegistry().get(id) ? id : null;
        } catch {
            return null;
        }
    }

    /** Refuse a named child whose agent the tree's identity cannot use, before the child exists. Unnamed children pass. */
    async assertRunAsMeChildAgent(parentSessionId: string, agent: { name?: string | null; namespace?: string | null; packageId?: string | null } | null): Promise<void> {
        if (!agent?.name) return;
        const restricted = await this._identityRestrictedSession(parentSessionId);
        const policy = await this._sessionIdentityPolicy(parentSessionId, restricted);
        const refusal = await this._agentIdentityRefusal(parentSessionId, policy, exactAgentName(agent), agent.packageId ?? null, agent.name);
        if (refusal) throw refusal;
    }

    async captureSpawnTools(parentSessionId: string, childConfig: SerializableSessionConfig,
        grant: import("./tool-grant.js").CapabilityToolGrant | undefined, ceiling: import("./tool-grant.js").ToolCeiling | undefined,
        agent: WorkflowAgentDefinition | null, legacyToolNames = false,
        prepareParent?: () => Promise<void>,
        captured?: SpawnToolAuthority): Promise<{ toolGrant?: WorkflowToolBinding; toolCeiling?: string[]; boundAgentPackageId?: string }> {
        if (grant !== undefined && !isCapabilityToolGrant(grant)) throw new CapabilityGrantError("Invalid spawn grant.");
        if (ceiling !== undefined && !isToolCeiling(ceiling)) throw new CapabilityGrantError("tools must be none or a list of 1 to 64 distinct tool names.");
        if (prepareParent) {
            return this.withRunTurnLock(parentSessionId, "captureSpawnTools", async () => {
                const authority = await this.readSpawnToolAuthority(parentSessionId);
                const { parent, owner } = authority;
                if (parent && !parent.isSystem && owner
                    && (!this.usableWarmSession(parentSessionId) || !this.workflowParentConfigs.has(parentSessionId)
                        || !this.sessionConfigs.has(parentSessionId))) {
                    await prepareParent();
                }
                return this.captureSpawnTools(parentSessionId, childConfig, grant, ceiling, agent, legacyToolNames, undefined, authority);
            });
        }
        const parentCeiling = this.sessionConfigs.get(parentSessionId)?.workflowToolLimit
            ?? (await this.sessionCatalog?.getSessionCreationConfig?.(parentSessionId))?.toolCeiling
            ?? childConfig.toolCeiling;
        const ownCeiling = ceiling === "none" ? [] : ceiling;
        const effectiveCeiling = Array.isArray(parentCeiling) ? (ownCeiling ?? parentCeiling).filter(name =>
            parentCeiling.includes(name) || parentCeiling.includes(`custom:${name}`)) : ownCeiling;
        if (legacyToolNames) return effectiveCeiling ? { toolCeiling: [...effectiveCeiling] } : {};
        // A child in a tree whose identity has no Workflow binding (policy.session.workflowBinding, frozen at seal) gets
        // none: its tools are the identity allowlist (cut by the ceiling).
        const parentRestricted = await this._identityRestrictedSession(parentSessionId);
        const parentSession = await this._sessionIdentityPolicy(parentSessionId, parentRestricted);
        if (agent?.name) {
            const refusal = await this._agentIdentityRefusal(parentSessionId, parentSession, exactAgentName(agent), agent.packageId ?? null, agent.name);
            if (refusal) throw refusal;
        }
        if (!parentSession.workflowBinding) {
            if (agent?.initialRequiredTool && effectiveCeiling
                && !effectiveCeiling.includes(agent.initialRequiredTool) && !effectiveCeiling.includes(`custom:${agent.initialRequiredTool}`)) {
                throw new WorkflowToolAuthorityError(`tools leaves out required tool '${agent.initialRequiredTool}'. No child was created.`);
            }
            return effectiveCeiling ? { toolCeiling: [...effectiveCeiling] } : {};
        }
        const authority = captured ?? await this.readSpawnToolAuthority(parentSessionId);
        const { parent, owner } = authority;
        if (parent && (parent.isSystem || !owner)) {
            if (Array.isArray(grant)) throw new CapabilityGrantError("An ownerless or system parent cannot grant package capabilities.");
            if (agent?.initialRequiredTool && effectiveCeiling
                && !effectiveCeiling.includes(agent.initialRequiredTool) && !effectiveCeiling.includes(`custom:${agent.initialRequiredTool}`)) {
                throw new WorkflowToolAuthorityError(`tools leaves out required tool '${agent.initialRequiredTool}'. No child was created.`);
            }
            return effectiveCeiling ? { toolCeiling: [...effectiveCeiling] } : {};
        }
        const binding = await this.captureWorkflowToolBinding(parentSessionId, true, authority);
        const node: WorkflowIRAgent = {
            id: "spawn", type: "agent", description: null,
            invoke: agent ? { agent: { name: agent.name, package: null, version: null } } : { prompt: "spawn" },
            hasInput: false, input: null, inputSchema: null, outputSchema: null, outcomes: ["done"],
            timeoutSeconds: 1, next: { done: "end" }, grant: grant ?? (agent ? "none" : "all"),
            ...(effectiveCeiling ? { tools: effectiveCeiling } : {}),
        };
        const offer = await this.describeWorkflowAgentTools(node, binding, parentSessionId, agent, owner);
        if (!offer.binding) throw new WorkflowToolAuthorityError("The spawned child's capability grant could not be captured.");
        if (agent?.initialRequiredTool && effectiveCeiling
            && !effectiveCeiling.includes(agent.initialRequiredTool) && !effectiveCeiling.includes(`custom:${agent.initialRequiredTool}`)) {
            throw new WorkflowToolAuthorityError(`tools leaves out required tool '${agent.initialRequiredTool}'. No child was created.`);
        }
        const toolGrant = { ...binding, ...offer.binding, agentStepStateId: "spawn" };
        if (binding.inMemory) {
            const tools = binding.inMemory.tools.filter(tool => toolGrant.tools.some(granted => granted.name === tool.name));
            if (tools.length || binding.inMemory.policy) toolGrant.inMemory = { ...binding.inMemory, tools };
            else delete toolGrant.inMemory;
        }
        const agentSource = agent?.packageId ? this.workerDefaults.getCapabilitySources?.().find(source =>
            source.id === agent.packageId || source.packageId === agent.packageId) : undefined;
        if (agentSource && agent?.packageId) {
            toolGrant.sourceRevisions[agentSource.id] = agentSource.revision;
            const snapshot = await this.workerDefaults.getWorkflowCapabilitySnapshot?.(toolGrant, undefined, false);
            if (snapshot) {
                toolGrant.packagePins = snapshot.labels.packagePins;
                toolGrant.toolSources = snapshot.labels.toolSources;
            }
        }
        // Ordinary unnamed spawns retain their original non-package tool-name inheritance.
        if (!agent && childConfig.toolNames) {
            toolGrant.config = { ...toolGrant.config, toolNames: [...childConfig.toolNames] };
        }
        return { toolGrant, ...(effectiveCeiling ? { toolCeiling: [...effectiveCeiling] } : {}),
            ...(agentSource && agent?.packageId ? { boundAgentPackageId: pinnedAgentPackageId(agent.packageId, agentSource.revision) } : {}) };
    }

    async describeWorkflowAgentTools(node: WorkflowIRAgent, binding: WorkflowToolBinding | null, callerSessionId: string,
        agent: WorkflowAgentDefinition | null, capturedOwner?: WorkflowToolBinding["owner"] | null): Promise<WorkflowAgentToolOffer> {
        const owner = capturedOwner !== undefined ? capturedOwner
            : this.sessionCatalog ? await resolveEffectiveSpawnOwner(id => this.sessionCatalog!.getSession(id), callerSessionId) : null;
        const mcpCaller = await this._mcpCallerIdentityId(callerSessionId).catch(() => null);
        const mcpDefaultId = identityRegistry().defaultIdentity().id;
        const contextAdmits = (server: string) => mcpServerServesIdentity(this.workerDefaults.mcpIdentityContexts, server, mcpCaller, mcpDefaultId);
        const config: SerializableSessionConfig = agent ? {
            boundAgentName: agent.name, ...(agent.packageId ? { boundAgentPackageId: agent.packageId } : {}),
            toolNames: agent.tools ?? [],
        } : {};
        const copy = resolveBoundAgentCopy(this.workerDefaults, config, agentOwnerKey(owner));
        config.toolNames = [...new Set([...(this.workerDefaults.frameworkBaseToolNames ?? []),
            ...(this.workerDefaults.appDefaultToolNames ?? []), ...(copy?.toolNames ?? config.toolNames ?? [])])];
        const liveSources = this.workerDefaults.getCapabilitySources?.() ?? [];
        let scoped = binding?.agentStepBindings ? workflowAgentStepBinding(binding, node.id) : null;
        const capturedSources = binding ? await this.workerDefaults.getWorkflowCapabilitySnapshot?.(scoped ?? binding, undefined, true) : null;
        const memorySource = binding ? this.inMemoryCapabilitySource(binding) : null;
        const sources = [...(capturedSources?.sources ?? []), ...liveSources.filter(source =>
            !(capturedSources?.sources ?? []).some(pinned => pinned.id === source.id)), ...(memorySource ? [memorySource] : [])];
        const declared: { sourceId: string; tool: WorkflowToolBinding["tools"][number] }[] = [];
        if (binding?.agentStepTools === "selections" && !scoped) {
            for (const name of copy?.toolNames ?? agent?.tools ?? []) {
                if (isWorkflowControlTool(name) || isWorkflowCanvasTool(name)) continue;
                const matches = sources.filter(source => visibleCapabilitySource(source, binding.owner) && source.tools.has(name));
                const provider = matches.find(source => source === memorySource)
                    ?? matches.find(source => source.source === "static")
                    ?? matches.find(source => source.id === (copy?.packageId ?? agent?.packageId))
                    ?? (matches.length === 1 ? matches[0] : undefined);
                if (!provider && matches.length > 1) {
                    throw new CapabilityGrantError(`Declared tool '${name}' is ambiguous across accessible packages.`);
                }
                if (provider) declared.push({ sourceId: provider.id, tool: declaredWorkflowGrant(provider.tools.get(name)!) });
            }
            const identity = agent ? { name: agent.name, namespace: agent.namespace, packageId: agent.packageId,
                packageScope: agent.packageScope } : null;
            const captured = captureWorkflowAgentStepBinding(node, binding, sources, declared, identity);
            scoped = { ...binding, ...captured, agentStepStateId: node.id };
            if (agent) {
                const ownedMcp = this.workerDefaults.agentMcpServers?.[agent.packageId
                    ? packageAgentKey(agent.packageId, agent.name) : agent.name] ?? {};
                for (const server of Object.keys(ownedMcp)) {
                    if (!contextAdmits(server)) continue;
                    const matches = sources.filter(source => visibleCapabilitySource(source, binding.owner)
                        && Object.hasOwn(source.mcpServers, server));
                    const provider = matches.find(source => source.id === (copy?.packageId ?? agent.packageId))
                        ?? matches.find(source => source.source === "static")
                        ?? (matches.length === 1 ? matches[0] : undefined);
                    if (!provider && matches.length > 1) throw new CapabilityGrantError(`Declared MCP server '${server}' is ambiguous across accessible packages.`);
                    if (!provider) continue;
                    const serverConfig = provider.mcpServers[server]!;
                    if (serverConfig.allowedAgents && !mcpAllowlistAdmits(serverConfig.allowedAgents, identity)) continue;
                    scoped.mcpSources = { ...scoped.mcpSources, [server]: provider.id };
                    scoped.sourceRevisions[provider.id] = provider.revision;
                }
            }
            const snapshot = await this.workerDefaults.getWorkflowCapabilitySnapshot?.(scoped, undefined, true);
            if (snapshot) {
                scoped.packagePins = snapshot.labels.packagePins;
                scoped.toolSources = snapshot.labels.toolSources;
            }
        }
        const admitted = scoped ? new Set(scoped.tools.map(tool => tool.name)) : null;
        const own = this._resolveTools(undefined, admitted ? { ...config, toolNames: config.toolNames.filter(name => !admitted.has(name)) }
            : config, copy?.packageId ?? agent?.packageId);
        const callerKind = this.sessionSandboxKindCache.get(callerSessionId)?.kind;
        const offerSandboxSelection = this._offersToolsSandboxes(owner, callerKind)
            || (binding?.toolsSandbox != null && binding.toolsSandbox.kind !== "null");
        const defaults = [...ManagedSession.systemToolDefs({
            workspaceTools: config.toolNames.includes("set_session_workspace"),
        }), ...ManagedSession.subAgentToolDefs({
            workflowAgentChild: true, workflowInsideWorkflow: true, workflowContext: "none",
        }), ...this._createSessionFactTools({ isCrawler: false }), ...this._createSessionGraphTools({ isCrawler: false }),
        ...(this.sessionCatalog ? createInspectTools({
            catalog: this.sessionCatalog, duroxideClient: this._duroxideClient ?? undefined,
            factStore: this.factStore ?? undefined, resolveViewer: () => this._resolveInspectViewer(callerSessionId),
            artifactStore: this.artifactStore ?? null, sessionId: callerSessionId,
            knownModelNames: () => catalogModelNames(this.workerDefaults.modelProviders),
            reservedMcpServerNames: [...new Set([...(this.workerDefaults.deploymentMcpNames ?? []),
                ...(this.workerDefaults.mcpAllowedAgents?.keys() ?? [])])],
            ...(offerSandboxSelection ? { includeToolsSandboxSelection: true } : {}),
            hasManagedToolsSandboxProvider: () => this._hasManagedToolsSandboxProvider(),
        }) : [])];
        const mcp = Object.fromEntries(Object.entries({ ...this.workerDefaults.baseMcpServers,
            ...(agent ? this.workerDefaults.agentMcpServers?.[agent.packageId ? packageAgentKey(agent.packageId, agent.name) : agent.name] : {}) })
            .filter(([server]) => contextAdmits(server)));
        const native = COPILOT_NATIVE_TOOL_NAMES.filter(name => !NATIVE_EXCLUDED_TOOLS.includes(name)
            && (name !== "task" || this.workerDefaults.nativeSubagents === "sync"));
        const offer = workflowAgentToolOffer(node, scoped ?? binding, sources, [...own, ...defaults], mcp, agent, native);
        if (scoped) offer.binding = {
            capabilities: scoped.capabilities, tools: scoped.tools, sourceRevisions: scoped.sourceRevisions,
            ...(scoped.packagePins ? { packagePins: scoped.packagePins } : {}),
            ...(scoped.toolSources ? { toolSources: scoped.toolSources } : {}),
            ...(scoped.mcpSources ? { mcpSources: scoped.mcpSources } : {}),
        };
        return offer;
    }

    private workflowAgentFingerprint(config: SerializableSessionConfig, owner: import("./types.js").SessionOwnerInfo): string {
        const copy = resolveBoundAgentCopy(this.workerDefaults, config, agentOwnerKey(owner));
        return capabilityHash(copy ? { packageId: copy.packageId, toolNames: copy.toolNames }
            : { boundAgentName: config.boundAgentName ?? null });
    }

    private inMemoryCapabilitySource(binding: Pick<WorkflowToolBinding, "owner" | "inMemory">): CapabilitySource | null {
        const memory = binding.inMemory;
        if (!memory?.tools.length) return null;
        const tools = new Map<string, Tool<any>>();
        for (const grant of memory.tools) {
            const current = this.sessionApplicationTools.get(memory.ancestorSessionId)?.find(tool => tool.name === grant.name);
            // SESSION-TOOL-BIND (option (a), condition 1): an ancestor's per-session tool is never bound in a descendant. The
            // copy carries a session origin that never binds, so it is neither offered nor invocable there and never takes
            // the worker's global row of its name; the spawn itself still succeeds.
            tools.set(grant.name, markSessionToolOrigin({
                ...(current ? structuredClone(toolDeclarationForFingerprint(current)) : {
                    name: grant.name, description: `Unavailable inherited tool: ${grant.name}`,
                    parameters: { type: "object", properties: {} } }),
                handler: this.inheritedToolHandler(memory.ancestorSessionId, grant),
            }, () => false));
        }
        return { id: `static:session:${memory.ancestorSessionId}`, name: "Session application tools",
            source: "static", scope: "user", owner: binding.owner, revision: capabilityHash(memory.tools),
            tools, mcpServers: {}, artifacts: [] };
    }

    private inheritedToolHandler(ancestor: string, grant: WorkflowToolGrant): NonNullable<Tool["handler"]> {
        return async (args, invocation) => {
            const tool = this.sessionApplicationTools.get(ancestor)?.find(candidate => candidate.name === grant.name);
            if (!tool) throw new WorkflowToolAuthorityError(
                `In-memory tool '${grant.name}' from session '${ancestor}' is unavailable on this worker.`);
            const currentGrant = workflowToolGrant({ name: tool.name,
                input_schema: toolDeclarationForFingerprint(tool).parameters ?? { type: "object", properties: {} } });
            if (!workflowToolGrantHashMatches(grant, currentGrant.schemaHash)) {
                throw new WorkflowToolAuthorityError(`In-memory tool '${grant.name}' contract changed since spawn admission.`);
            }
            if (!tool.handler) throw new WorkflowToolAuthorityError(`In-memory tool '${grant.name}' handler is unavailable.`);
            return tool.handler(args, invocation);
        };
    }

    private inheritedPolicyReference(memory: NonNullable<WorkflowToolBinding["inMemory"]>):
        Pick<ManagedSessionConfig, "hooks"> & Pick<SessionConfig, "onPermissionRequest"> {
        const ancestor = memory.ancestorSessionId;
        const unavailable = () => new WorkflowToolAuthorityError(
            `Inherited in-memory policy from session '${ancestor}' is unavailable on this worker.`);
        const resolve = () => {
            const config = this.clientSessionConfigs.get(ancestor);
            if (!hasRequiredInMemoryPolicy(memory, config)) throw unavailable();
            return config!;
        };
        const hooks = Object.fromEntries(Object.entries(resolve().hooks ?? {})
            .filter(([, hook]) => typeof hook === "function").map(([name]) => [name, async (...args: unknown[]) => {
                const hook = Reflect.get(resolve().hooks ?? {}, name);
                if (typeof hook !== "function") throw unavailable();
                return Reflect.apply(hook, undefined, args);
            }]));
        return {
            hooks,
            onPermissionRequest: async (request, invocation) => {
                const config = resolve();
                const handler = hasInMemoryPermission(config) ? config.onPermissionRequest : undefined;
                return typeof handler === "function" ? handler(request, invocation) : approvePermissionForSession(request);
            },
        };
    }

    private readWorkflowBindingRecord(handleId: string, recordSessionId: string): Promise<Record<string, unknown> | null> {
        const existing = this.workflowBindingRecords.get(handleId);
        if (existing?.recordSessionId === recordSessionId) return existing.read;
        const read = this.sessionCatalog?.getSessionCreationConfig?.(recordSessionId) ?? Promise.resolve(null);
        const record = { recordSessionId, read };
        this.workflowBindingRecords.set(handleId, record);
        void read.catch(() => {
            if (this.workflowBindingRecords.get(handleId) === record) this.workflowBindingRecords.delete(handleId);
        });
        return read;
    }

    private checkRecordedWorkflowBinding(creation: Record<string, unknown> | null, binding: WorkflowToolBinding, spawned: boolean): void {
        const root = readWorkflowToolBinding(spawned ? creation?.toolGrant : creation?.workflowReadmissionBinding ?? creation?.workflowToolBinding);
        const recorded = !spawned && root && binding.agentStepStateId ? workflowAgentStepBinding(root, binding.agentStepStateId) : root;
        if ((spawned && !recorded) || (recorded && canonicalJson(recorded) !== canonicalJson(JSON.parse(JSON.stringify(binding))))) {
            throw new WorkflowToolAuthorityError("Workflow tool binding changed.");
        }
    }

    private async checkSpawnBindingRow(sessionId: string, row: Awaited<ReturnType<SessionCatalog["getSession"]>>,
        binding: WorkflowToolBinding): Promise<void> {
        if (!row || row.deletedAt || row.parentSessionId !== binding.parentSessionId) {
            throw new WorkflowToolAuthorityError("Workflow parent authority is no longer available.");
        }
        const owner = row.owner ?? await resolveEffectiveSpawnOwner(id =>
            id === sessionId ? Promise.resolve(row) : this.sessionCatalog!.getSession(id), sessionId);
        if (owner?.provider !== binding.owner.provider || owner?.subject !== binding.owner.subject) {
            throw new WorkflowToolAuthorityError("Workflow owner changed.");
        }
    }

    private workflowSources(snapshot: WorkflowCapabilitySnapshot | null): CapabilitySource[] {
        const live = this.workerDefaults.getCapabilitySources?.();
        if (!snapshot) return live ?? [];
        return [...(live ?? snapshot.sources).filter(source => source.source === "static"),
            ...snapshot.sources.filter(source => source.source === "published")];
    }

    private async cachedWorkflowSnapshot(handleId: string, binding: WorkflowToolBinding,
        creation?: Record<string, unknown> | null, load = true): Promise<WorkflowCapabilitySnapshot | null> {
        const key = canonicalJson(JSON.parse(JSON.stringify(binding)));
        let entry = this.workflowSnapshots.get(handleId);
        if (!entry || entry.key !== key) {
            entry = { key, snapshot: null, loaded: false, checked: false };
            this.workflowSnapshots.set(handleId, entry);
        }
        let joined = false;
        while (entry.pending) {
            await entry.pending;
            joined = true;
            if (this.workflowSnapshots.get(handleId) !== entry) {
                throw new WorkflowToolAuthorityError("The delegated tool session is no longer available.");
            }
        }
        const epoch = this.workerDefaults.getAgentPackagesEpoch?.();
        const published = Object.keys(binding.sourceRevisions).some(id => !id.startsWith("static:"));
        // A standalone manager without an epoch retains its old live registry checks.
        const current = entry.checked && (!published || ((epoch !== undefined || joined) && entry.epoch === epoch));
        if (current && (!load || entry.loaded)) return entry.snapshot;
        const target = entry;
        const pending = (async () => {
            const retained = target.snapshot?.labels ?? creation?.workflowToolLabels as WorkflowToolLabels | undefined;
            const checked = current && load ? target.snapshot ?? undefined : undefined;
            const snapshot = await this.workerDefaults.getWorkflowCapabilitySnapshot?.(binding, retained, load, checked) ?? null;
            if (this.workflowSnapshots.get(handleId) !== target) {
                throw new WorkflowToolAuthorityError("The delegated tool session is no longer available.");
            }
            if (published && epoch !== undefined && this.workerDefaults.getAgentPackagesEpoch?.() !== epoch) {
                throw new WorkflowPackageCheckError("registry", { package: null, version: null, revision: null },
                    new Error("The package registry changed during tool admission; retry the check."));
            }
            target.snapshot = snapshot;
            target.epoch = epoch;
            target.loaded = load;
            target.checked = true;
            return snapshot;
        })();
        target.pending = pending;
        try { return await pending; }
        finally { if (target.pending === pending) delete target.pending; }
    }

    private async checkAgentToolContract(sessionId: string, binding: WorkflowToolBinding, snapshot: WorkflowCapabilitySnapshot | null,
        tool: string, spawned: boolean, method?: WorkflowToolGrant): Promise<void> {
        const visit = !spawned && this.workflowParentAgentTools.get(sessionId);
        const managed = this.sessions.get(sessionId);
        try {
            let annotation = this.checkWorkflowTool(binding, snapshot, tool, !visit);
            if (visit && method?.mcpServerName) {
                const metadata = await managed?.getWorkflowToolSession().rpc.tools.getCurrentMetadata();
                if (!metadata?.tools) throw new WorkflowToolAuthorityError("The Copilot tool catalog is unavailable.");
                const matches = metadata.tools.filter(item => item.name === method.name && item.namespacedName === method.namespacedName
                    && item.mcpServerName === method.mcpServerName && item.mcpToolName === method.mcpToolName);
                const current = matches.length === 1 ? workflowToolGrant(matches[0]) : undefined;
                if (checkWorkflowContract(method, current)?.kind === "description" && current) {
                    annotation = `${current.schemaHash}:${current.descriptionHash ?? ""}`;
                }
            }
            if (visit && annotation) await this.sessionCatalog!.workflowStore!().recordToolAnnotation(visit.nodeExecutionId, tool, annotation);
        } catch (error) {
            if (visit && error instanceof WorkflowToolChangedError) {
                const creation = await this.readWorkflowBindingRecord(sessionId, visit.workflowSessionId);
                const root = readWorkflowToolBinding(creation?.workflowReadmissionBinding ?? creation?.workflowToolBinding);
                const won = await this.sessionCatalog!.workflowStore!().pauseForToolChange(visit.nodeExecutionId, root ?? binding, error.changes, sessionId);
                if (won && this.workflowParentAgentTools.get(sessionId)?.nodeExecutionId === visit.nodeExecutionId) managed?.decideWorkflowVisit();
            }
            throw error;
        }
    }

    // Only inspect unrelated declarations for a notice, never as a condition of a successful call.
    private describeStaticChanges(error: WorkflowToolChangedError, binding: WorkflowToolBinding,
        snapshot: WorkflowCapabilitySnapshot | null): WorkflowToolChangedError {
        const sources = this.workflowSources(snapshot);
        const reported = new Set(error.changes.map(change => change.tool));
        for (const grant of binding.tools) {
            if (reported.has(grant.name) || grant.mcpServerName) continue;
            const provider = snapshot?.labels.toolSources[grant.name] ?? binding.toolSources?.[grant.name];
            if (!provider?.startsWith("static:")) continue;
            const source = sources.find(item => item.id === provider && visibleCapabilitySource(item, binding.owner));
            const tool = source?.tools.get(grant.name);
            const change = compareWorkflowTool(grant, tool && declaredWorkflowGrant(tool));
            if (change && change.kind !== "description") error.changes.push(change);
        }
        return error;
    }

    private checkWorkflowTool(binding: WorkflowToolBinding, snapshot: WorkflowCapabilitySnapshot | null, tool: string, strict = false): string | undefined {
        const grant = binding.tools.find(candidate => workflowToolAliases(candidate).includes(tool));
        const name = grant?.name ?? tool;
        if (snapshot) refuseLostWorkflowTool(name, snapshot);
        // The script resolver owns unmatched-name refusals, including control and live-session tools.
        if (!grant) return;
        const provider = snapshot?.labels.toolSources[name] ?? binding.toolSources?.[name];
        if (binding.inMemory?.tools.some(candidate => candidate.name === name)) return; // Its reference handler checks the live map.
        const sources = this.workflowSources(snapshot);
        // Preserve the static namesake check even when a published source owns this grant.
        const namesake = sources.filter(candidate => candidate.source === "static")
            .map(candidate => candidate.tools.get(name)).find(Boolean);
        const check = (declaration: Tool | undefined, exact: boolean) => {
            const current = declaration && declaredWorkflowGrant(declaration);
            if (exact && (!current || !workflowToolGrantHashMatches(grant, current.schemaHash))) {
                throw new WorkflowToolAuthorityError(`Tool '${name}' is unavailable or its contract changed since workflow admission.`);
            }
            if (exact) return;
            try {
                if (checkWorkflowContract(grant, current)?.kind === "description" && current) {
                    return `${current.schemaHash}:${current.descriptionHash ?? ""}`;
                }
            } catch (error) {
                if (error instanceof WorkflowToolChangedError) throw this.describeStaticChanges(error, binding, snapshot);
                throw error;
            }
        };
        const source = provider ? sources.find(candidate => candidate.id === provider)
            : sources.find(candidate => candidate.source === "static" && candidate.tools.has(name));
        const current = source?.tools.get(name);
        const annotation = namesake && namesake !== current ? check(namesake, strict) : undefined;
        if (grant.mcpServerName) return annotation;
        if (source && !visibleCapabilitySource(source, binding.owner)) {
            throw new WorkflowToolAuthorityError(`Tool '${name}' is unavailable or its contract changed since workflow admission.`);
        }
        if (provider || current) return check(current, strict) ?? annotation;
        return annotation;
    }

    private async readWorkflowAgentBinding(sessionId: string, context: WorkflowAgentToolContext,
        onChild?: (row: Awaited<ReturnType<SessionCatalog["getSession"]>>) => void): Promise<WorkflowToolBinding | null> {
        const catalog = this.sessionCatalog;
        if (!catalog?.getSessionCreationConfig) {
            throw new WorkflowToolAuthorityError("Workflow agent tool authority is unavailable.");
        }
        const creation = await this.readWorkflowBindingRecord(sessionId, context.workflowSessionId);
        const binding = readWorkflowToolBinding(creation?.workflowReadmissionBinding ?? creation?.workflowToolBinding);
        if (binding?.agentStepTools !== "selections") return null;
        if (!catalog.workflowStore) throw new WorkflowToolAuthorityError("Workflow agent tool authority is unavailable.");
        const store = catalog.workflowStore();
        const [child, invocation, node] = await Promise.all([
            catalog.getSession(sessionId), store.readAgentInvocation(context.nodeExecutionId), store.readNodeExecution(context.nodeExecutionId),
        ]);
        if (!child || child.deletedAt || child.parentSessionId !== context.workflowSessionId
            || invocation?.childSessionId !== sessionId || invocation.workflowSessionId !== context.workflowSessionId
            || !node || node.state !== "pending") throw new WorkflowToolAuthorityError("Workflow agent visit is no longer available.");
        const scoped = workflowAgentStepBinding(binding, node.nodeId);
        try {
            const snapshot = await this.authorizeWorkflowTools(context.workflowSessionId, scoped, undefined, true, false, sessionId);
            // A removed export cannot reach a handler. Detect that loss before constructing the visit's tool list.
            for (const grant of scoped.tools) {
                const sourceId = scoped.toolSources?.[grant.name];
                if (sourceId?.startsWith("static:")) {
                    const source = this.workflowSources(snapshot).find(item => item.id === sourceId);
                    if (grant.mcpServerName) {
                        const server = source?.mcpServers[grant.mcpServerName];
                        if (!server || (grant.mcpToolName && server.tools && !server.tools.includes("*") && !server.tools.includes(grant.mcpToolName))) {
                            checkWorkflowContract(grant);
                        }
                    } else if (!source?.tools.has(grant.name)) this.checkWorkflowTool(scoped, snapshot, grant.name);
                }
            }
        } catch (error) {
            if (error instanceof WorkflowToolChangedError) await store.pauseForToolChange(context.nodeExecutionId, binding, error.changes, sessionId);
            throw error;
        }
        onChild?.(child);
        return scoped;
    }

    private async authorizeWorkflowTools(sessionId: string, binding: WorkflowToolBinding, tool?: string, load = true, spawned = false,
        handleId = sessionId, onAdmissionRow?: (row: NonNullable<Awaited<ReturnType<SessionCatalog["getSession"]>>>) => void)
        : Promise<WorkflowCapabilitySnapshot | null> {
        if (!this.sessionCatalog || binding.policy !== WORKFLOW_TOOL_POLICY) throw new WorkflowToolAuthorityError("Workflow tool policy is unavailable.");
        const [child, parent, creation] = await Promise.all([
            this.sessionCatalog.getSession(sessionId), spawned ? null : this.sessionCatalog.getSession(binding.parentSessionId),
            this.readWorkflowBindingRecord(handleId, sessionId),
        ]);
        if (!child || child.deletedAt || child.parentSessionId !== binding.parentSessionId
            || (!spawned && (child.sessionKind !== "workflow" || !parent || parent.deletedAt || parent.isSystem
                || ["completed", "failed", "cancelled"].includes(parent.state ?? "")))) {
            throw new WorkflowToolAuthorityError("Workflow parent authority is no longer available.");
        }
        const owner = (handleId !== sessionId || onAdmissionRow) && child.owner ? child.owner
            : await resolveEffectiveSpawnOwner(id => this.sessionCatalog!.getSession(id), sessionId);
        if (owner?.provider !== binding.owner.provider || owner?.subject !== binding.owner.subject) throw new WorkflowToolAuthorityError("Workflow owner changed.");
        this.checkRecordedWorkflowBinding(creation, binding, spawned);
        if (!spawned && binding.config.boundAgentSource === "deployment" && binding.config.boundAgentName) {
            let copy: AgentCopyEntry | undefined;
            try { copy = resolveBoundAgentCopy(this.workerDefaults, binding.config, agentOwnerKey(owner)); }
            catch (error) {
                if (!(error instanceof BoundAgentPackageUnavailableError)) throw error;
                if (!binding.tools.length) throw new WorkflowToolAuthorityError("The parent's deployment agent is no longer available.");
                throw new WorkflowToolChangedError(binding.tools.map(grant =>
                    ({ tool: grant.name, admitted: grant.schema ?? null, current: null, kind: "removed" })),
                "The parent's deployment agent is no longer available.");
            }
            const additions = binding.config.namedAgentToolAdditions ?? [];
            const captured = (binding.config.toolNames ?? []).filter(name =>
                !(this.workerDefaults.frameworkBaseToolNames ?? []).includes(name)
                && !(this.workerDefaults.appDefaultToolNames ?? []).includes(name) && !additions.includes(name));
            const removed = binding.tools.filter(grant => captured.includes(grant.name) && !copy?.toolNames?.includes(grant.name));
            if (removed.length) {
                throw this.describeStaticChanges(new WorkflowToolChangedError(removed.map(grant =>
                    ({ tool: grant.name, admitted: grant.schema ?? null, current: null, kind: "removed" })),
                "The parent's deployment agent tool names changed after workflow admission."), binding, null);
            }
        }
        const retained = creation?.workflowToolLabels as WorkflowToolLabels | undefined;
        const snapshot = await this.cachedWorkflowSnapshot(handleId, binding, creation, load);
        if (snapshot && load && !binding.agentStepStateId && this.sessionCatalog.saveWorkflowToolLabels
            && (Object.keys(snapshot.labels.packagePins).some(id => !binding.packagePins?.[id] && !retained?.packagePins[id])
                || Object.keys(snapshot.labels.toolSources).some(name => !binding.toolSources?.[name] && !retained?.toolSources[name]))) {
            snapshot.labels = await this.sessionCatalog.saveWorkflowToolLabels(sessionId, binding, snapshot.labels);
            if (creation) creation.workflowToolLabels = snapshot.labels;
        }
        if (tool) this.checkWorkflowTool(binding, snapshot, tool, spawned);
        onAdmissionRow?.(child);
        return snapshot;
    }

    private async workflowsPinningPackage(parentSessionId: string, packageId: string) {
        const catalog = this.sessionCatalog;
        if (!catalog?.workflowStore || !catalog.getDescendantSessionIds) return [];
        const store = catalog.workflowStore();
        const result: Array<{ workflowId: string; name: string; package: string; version: string }> = [];
        for (const id of await catalog.getDescendantSessionIds(parentSessionId)) {
            const row = await catalog.getSession(id);
            if (!row || row.deletedAt || row.parentSessionId !== parentSessionId || row.sessionKind !== "workflow") continue;
            const creation = await catalog.getSessionCreationConfig?.(id);
            const binding = readWorkflowToolBinding(creation?.workflowReadmissionBinding ?? creation?.workflowToolBinding);
            if (!binding || binding.parentSessionId !== parentSessionId || !binding.sourceRevisions[packageId]) continue;
            const run = (await store.listRuns(id)).find(candidate => ["admitted", "running", "paused"].includes(candidate.status));
            if (!run) continue;
            const pin = (await readWorkflowPackagePins(catalog, id)).find(candidate => candidate.packageId === packageId);
            if (!pin?.package || !pin.version) continue;
            const revision = await store.readRevision(id, run.revision);
            result.push({ workflowId: id, name: revision?.name ?? id, package: pin.package, version: pin.version });
            if (result.length === 20) break;
        }
        return result;
    }

    /**
     * An owner-bound Workflow script's display-only canvas call (draw/update/read/show_canvas), run host-side with the
     * Workflow session as the writer through the same canvas operations agent steps use: the target must be named (D1),
     * must be in the writer's own owner-bound tree, and the canvas stays display-only. No credential is used.
     * Returns the canvas result object, or `{ error, code? }`.
     */
    async runIdentityScriptCanvasTool(workflowSessionId: string, name: string, rawArgs: unknown): Promise<Record<string, unknown>> {
        if (!this.sessionCatalog || !this.artifactStore) return { error: `${name} is unavailable: this worker has no canvas store.` };
        if (!(await catalogSessionFeatures(this.sessionCatalog as any, workflowSessionId)).canvas) {
            const refused = identityRouteRefusal(name, "refuse-flag-canvas")!;
            return { error: refused.message, code: refused.code };
        }
        const args: Record<string, any> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs as Record<string, any> : {};
        const ops = createCanvasOperations({
            catalog: this.sessionCatalog, artifactStore: this.artifactStore, factStore: null,
            writerSessionId: workflowSessionId, workerNodeId: this.workspaceWorkerNodeId ?? os.hostname(), agentIdentity: null, mode: "script",
        });
        const target = {
            ...(args.slot !== undefined ? { slot: args.slot } : {}),
            ...(args.session_id !== undefined ? { session_id: String(args.session_id) } : {}),
        };
        const note = args.note ? String(args.note) : undefined;
        switch (name) {
            case "draw_canvas": {
                if (args.html !== undefined && typeof args.html !== "string") return { error: "html must be a string (the complete document; empty string clears)." };
                const fromArtifact = args.fromArtifact && typeof args.fromArtifact === "object" ? args.fromArtifact : null;
                if ((typeof args.html === "string") === Boolean(fromArtifact)) return { error: "pass exactly one source — html or fromArtifact." };
                if (fromArtifact && !String(fromArtifact.filename || "").trim()) return { error: "fromArtifact.filename is required." };
                if (typeof args.html === "string" && Buffer.byteLength(args.html, "utf8") > 900_000) return { error: "canvas document is over 900 KB." };
                // The agent tool's rule: a contract is normalized, and dropped on a cleared canvas.
                const contract = args.html === "" ? {} : normalizeCanvasResponseContract(args.responseContract);
                if (contract.error) return { error: `invalid responseContract: ${contract.error}` };
                const result: any = await ops.drawCanvas({
                    ...target, ...(args.name !== undefined ? { name: String(args.name) } : {}),
                    ...(typeof args.html === "string" ? { html: args.html } : {}),
                    ...(fromArtifact ? { fromArtifact: {
                        ...(fromArtifact.sessionId ? { sessionId: String(fromArtifact.sessionId) } : {}),
                        filename: String(fromArtifact.filename),
                        ...(fromArtifact.expectedSha256 ? { expectedSha256: String(fromArtifact.expectedSha256) } : {}),
                    } } : {}),
                    note,
                    ...(contract.contract !== undefined ? { responseContract: contract.contract } : {}),
                });
                if (result?.error) return result;
                return { drawn: true, rev: result.rev, ...(result.slot ? { slot: result.slot } : {}), sizeBytes: result.sizeBytes };
            }
            case "update_canvas": {
                const hasData = args.data !== undefined;
                if (hasData === (args.patch !== undefined)) return { error: "pass exactly one of data or patch." };
                const body = hasData ? args.data : args.patch;
                if (!body || typeof body !== "object" || Array.isArray(body)) return { error: `${hasData ? "data" : "patch"} must be a JSON object.` };
                if (Buffer.byteLength(JSON.stringify(body), "utf8") > 32_768) return { error: "tick is over the 32768-byte cap." };
                const result: any = await ops.updateCanvas({ ...(hasData ? { data: body } : { patch: body }), note, ...target });
                if (result?.error) return result;
                return { updated: true, mode: result.mode ?? (hasData ? "data" : "patch"),
                    ...(result.dataRev !== undefined ? { dataRev: result.dataRev } : {}), ...(result.seq !== undefined ? { seq: result.seq } : {}) };
            }
            case "show_canvas": {
                const result: any = await ops.showCanvas(target);
                if (result?.error) return result;
                return { presented: true, slot: result.slot, rev: result.rev };
            }
            case "read_canvas": {
                const result: any = await ops.readCanvas({
                    offset: args.offset, maxBytes: args.maxBytes, manifestOnly: Boolean(args.manifestOnly),
                    includeData: Boolean(args.include_data ?? args.includeData), ...target,
                });
                return result;
            }
            default:
                return { error: `${name} is not a display-only canvas tool.` };
        }
    }

    /**
     * A workflow script state's tool executor (adversarial review RT-2 and its verifications, VR-1..3, E1b and E1c).
     * Each state (each parallel branch included) gets its own executor; the executors of one workflow session share one
     * native tool session, because the native session belongs to the workflow's session id (its lock, configuration,
     * workspace hold and background tasks). Their tool calls run one at a time, so parallel branches stay live: a
     * branch that waits for a sibling's tool call is not blocked for the sibling's whole script.
     * - The share is reserved before anything is awaited; a new share waits for the previous one's teardown, and a
     *   failure barrier blocks it (VR-2).
     * - The owner's authorization, the setup and the executor's tool catalog check each have a deadline, and the
     *   script's end stops the authorization at once (E1-R2). A late setup or catalog check raises the barrier; when it
     *   ends and what it made is cleaned up, it lifts its own barrier (E1b-R3).
     * - `signal`: the script ended; an opening stops waiting, takes nothing, and an executor made too late is never
     *   handed out (E1-R3). The same holds when the worker is shutting down, or for an opening of an earlier worker
     *   generation (E1-R4).
     * - A call is checked when its turn comes, after its authorization and again just before it runs: its executor
     *   open, its script running, no barrier, no shutdown (VR-1, E1b-R2).
     * - An executor's close aborts the native session only while its own call runs, waits for that call, then stops the
     *   background tasks its own calls started (by task id; by start time only for a task no call claimed) while others
     *   still hold the share (VR-3); the last close tears the whole session down. A cancel that leaves work running
     *   raises the barrier.
     * - Only the share's lease, while it holds the session in the current generation, removes the warm handle,
     *   releases the folders or raises the barrier (E1b-R1).
     */
    async openWorkflowToolExecutor(sessionId: string, binding: WorkflowToolBinding, step: number,
        options: { signal?: AbortSignal; invocation?: WorkflowScriptInvocation; atDoor?: () => Promise<void>; ownLeaseEpoch?: () => number | undefined } = {})
        : Promise<WorkflowToolExecutor> {
        const invocation = options.invocation;
        const generation = this.workflowToolGeneration;
        const deadline = this.workflowToolSetupDeadlineMs;
        /** What blocks every owner of the workflow's tools: a failure that needs recovery, or a worker shutting down. */
        const refuseIfShut = (): void => {
            const causes = this.workflowExecutorFailures.get(sessionId);
            if (causes && causes.size > 0) throw new Error(`Workflow executor requires recovery: ${[...causes][0].error.message}`);
            if (this.workflowToolsClosing || this.workflowToolGeneration !== generation) {
                throw new Error("The worker is shutting down; workflow tools are unavailable.");
            }
        };
        const refuseIfBlocked = (): void => {
            refuseIfShut();
            if (options.signal?.aborted) throw new Error("The script ended before its workflow tools were available.");
        };
        /** The owner's authority, within the phase deadline, and stopped at once by the script's end (E1-R2). */
        const authorize = async (stopped: string, tool?: string): Promise<void> => {
            await untilAborted(withinDeadline(this.authorizeWorkflowTools(sessionId, binding, tool),
                "workflow authorization", deadline, () => undefined), options.signal, stopped);
        };
        refuseIfBlocked();
        const bindingKey = workflowToolBindingKey(binding);
        let share = this.workflowToolShares.get(sessionId);
        if (share && share.bindingKey !== bindingKey && invocation?.workflowSessionId === sessionId && options.signal) {
            // A cancelled visit can be terminal before its cleanup releases the native session.
            // TLA+: docs/formal/workflow/orchestration/WfToolReadmission.tla Drain
            const old = share;
            const creation = await untilAborted(withinDeadline(
                this.sessionCatalog?.getSessionCreationConfig?.(sessionId) ?? Promise.resolve(null),
                "workflow readmission", deadline, () => undefined), options.signal);
            refuseIfBlocked();
            const replacement = readWorkflowToolBinding(creation?.workflowReadmissionBinding);
            if (replacement && workflowToolBindingKey(replacement) === bindingKey) {
                if (old.owners > 0) {
                    old.draining ??= new Promise<void>(resolve => { old.drained = resolve; });
                    await untilAborted(old.draining, options.signal);
                }
                refuseIfBlocked();
                share = this.workflowToolShares.get(sessionId);
            }
        }
        if (share && share.bindingKey !== bindingKey) throw new Error("A workflow tool executor with other tools is already active.");
        if (!share) {
            // A failed setup can leave an admission record without a warm session to forget it.
            // TLA+: docs/formal/workflow/orchestration/WfToolReadmission.tla Open
            this.workflowBindingRecords.delete(sessionId);
            const previous = this.workflowToolTeardowns.get(sessionId) ?? Promise.resolve();
            const created: WorkflowToolShare = {
                bindingKey, owners: 0, tail: Promise.resolve(), ready: null as unknown as Promise<WorkflowToolSessionReady>,
                lease: { generation, pending: 0 }, late: false, taskOwners: new Map<string, object>(),
            };
            created.ready = withoutWorkflowPackageCheck(async () => {
                await previous.catch(() => undefined);
                // VR-2: the previous share's teardown may have failed while this one waited for it.
                refuseIfShut();
                // E1b-R1: this share's lease holds the session from its setup on.
                this.workflowToolHolders.set(sessionId, created.lease);
                return await this.setUpWorkflowToolShare(sessionId, binding, step, created);
            });
            created.ready.catch(() => undefined);
            this.workflowToolShares.set(sessionId, created);
            share = created;
        }
        // Reserved before anything is awaited, so no other owner's close can tear the share down under this one.
        share.owners += 1;
        const owned = share;
        /** This owner, for the background tasks its calls start (VR-3). */
        const me: object = {};
        let ready: WorkflowToolSessionReady;
        try {
            await authorize("The script ended before its workflow tools were available.");
            ready = await untilAborted(owned.ready, options.signal);
            refuseIfBlocked();
        } catch (error) {
            // Its reservation is released now; a teardown this starts goes on without it (a later share waits for it).
            void this.releaseWorkflowToolShare(sessionId, owned).catch(() => undefined);
            throw error;
        }
        // This owner's tool calls, each in its turn on the share. The tasks running after a call that were not running
        // before it are that call's (calls never overlap); each call's time window [since, until) is kept for a task no
        // listing caught (VR-3).
        const windows: Array<{ since: number; until: number }> = [];
        let released = false;
        const serially = <T>(run: () => Promise<T>): Promise<T> => workflowToolShareSerially(owned, async () => {
            const before = await this.workflowTaskIds(ready.managed);
            const since = Date.now();
            try {
                return await run();
            } finally {
                windows.push({ since, until: Date.now() });
                const after = await this.workflowTaskIds(ready.managed);
                const mine = new Set<string>();
                if (before && after) {
                    for (const id of after) {
                        if (!before.has(id) && !owned.taskOwners.has(id)) {
                            owned.taskOwners.set(id, me);
                            mine.add(id);
                        }
                    }
                }
                // E1c-R2: a task assigned to an owner that was already disposed is cancelled at once.
                if (released && mine.size > 0) {
                    try {
                        await cancelBackgroundTasksWithin(ready.managed, "workflow task cancel", undefined, { select: task => mine.has(task.id) });
                    } catch (error) {
                        this.raiseWorkflowBarrier(sessionId, owned.lease, normalizeError(error));
                    }
                }
            }
        });
        /** A task this owner's calls started: claimed by id, or else started within one of its calls. */
        const startedByMe = (task: { id: string; startedAt?: unknown }): boolean => {
            const owner = owned.taskOwners.get(task.id);
            if (owner !== undefined) return owner === me;
            const at = typeof task.startedAt === "string" ? Date.parse(task.startedAt)
                : typeof task.startedAt === "number" ? task.startedAt : Number.NaN;
            return Number.isFinite(at) && windows.some(window => at >= window.since && at < window.until);
        };
        let executor: WorkflowToolExecutor | undefined;
        const dispose = async ({ settled }: { settled: boolean } = { settled: true }): Promise<void> => {
            if (released) return;
            released = true;
            if (executor) this.workflowExecutors.delete(executor);
            try {
                // Its own call did not end after its abort: the shared session may still be running it.
                if (!settled) this.raiseWorkflowBarrier(sessionId, owned.lease, new Error("A workflow tool call did not end after it was aborted."));
                // While others hold the share, stop only the background tasks this owner's calls started (VR-3).
                if (owned.owners > 1 && windows.length > 0) {
                    try {
                        await cancelBackgroundTasksWithin(ready.managed, "workflow task cancel", undefined, { select: startedByMe });
                    } catch (error) {
                        const failure = normalizeError(error);
                        this.raiseWorkflowBarrier(sessionId, owned.lease, failure);
                        throw failure;
                    }
                }
            } finally {
                await this.releaseWorkflowToolShare(sessionId, owned);
            }
        };
        try {
            const managedWorkflowCtx = this.sessionManagedContexts.get(sessionId);
            const managedSandbox = managedWorkflowCtx && managedWorkflowCtx.binding.kind !== "null"
                ? (() => {
                    if (!this.toolsSandboxDispatcher) {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: `Managed Workflow session "${sessionId}" cannot open tool executor without a wired ToolsSandbox dispatcher.`,
                        });
                    }
                    const wfRunId = invocation?.runId ?? "";
                    const wfNodeExecId = invocation?.nodeExecutionId ?? "";
                    return {
                        sessionId,
                        dispatcher: this.toolsSandboxDispatcher,
                        catalog: managedWorkflowCtx.catalog,
                        ...(managedWorkflowCtx.definitions ? { definitions: managedWorkflowCtx.definitions } : {}),
                        workspace: managedWorkflowCtx.workspace,
                        workflowRunId: wfRunId,
                        nodeExecutionId: wfNodeExecId,
                        attempt: invocation?.attempt ?? 1,
                        ...(options.ownLeaseEpoch ? { ownLeaseEpoch: options.ownLeaseEpoch } : {}),
                        endInTurn: async (callId: string, toolName: string) => {
                            if (this.runsAlone(managedWorkflowCtx, toolName)) return;
                            await this.endWorkflowSandboxCalls(sessionId, [callId], { ownLeaseEpoch: options.ownLeaseEpoch?.(), inTurn: true }).catch(() => undefined);
                        },
                        checkIdentity: async (toolName: string) => {
                            const decision = await toolIdentityCallDecision(managedWorkflowCtx.tools.get(toolName) ?? { name: toolName }, {
                                resolveCaller: () => this._toolCallerIdentityId(sessionId), sessionTools: managedWorkflowCtx.sessionTools });
                            if (!decision.ok) throw new Error(`${decision.code}: ${decision.message}`);
                        },
                        classifyExecution: (toolName: string) => {
                            const route = managedWorkflowCtx.routingTable.routeFor(toolName);
                            if (route.route === "managed_read") return "read" as const;
                            if (route.route === "managed_write") return "write" as const;
                            return route.route === "system_worker" ? "worker" as const : "refuse" as const;
                        },
                    };
                })()
                : undefined;
            executor = await withinDeadline(createWorkflowToolExecutor({
                session: ready.managed.getWorkflowToolSession() as any, grants: binding.tools,
                excludedTools: binding.excludedTools,
                // Each call in its turn: its authority, bounded and stopped by the script's end, then the shared checks
                // after it and just before it runs (E1b-R2).
                authorize: name => authorize("The script ended; its workflow tool call did not run.", name),
                ...(options.atDoor ? { atDoor: options.atDoor } : {}), check: refuseIfShut, dispose, serially,
                ...(options.signal ? { signal: options.signal } : {}),
                ...(managedSandbox ? { managedSandbox } : {}),
                invocationPrefix: `${sessionId}/${step}/${randomUUID()}`,
                bindInvocation: (toolCallId: string, toolName: string) =>
                    ready.managed.bindWorkflowToolInvocation(toolCallId, toolName, invocation, options.signal),
            }), "workflow tool catalog check", deadline, late => this.lateWorkflowWork(sessionId, owned.lease,
                "A workflow tool catalog check did not finish in time.", late.then(() => undefined, () => undefined)));
            // E1-R3: made after the script ended or the worker began to shut down: it is never handed out.
            refuseIfBlocked();
        } catch (error) {
            await dispose().catch(() => undefined);
            throw error;
        }
        this.workflowExecutors.add(executor);
        return executor;
    }

    /** The ids of a native session's running background tasks, or null when they cannot be listed in time (VR-3). */
    private async workflowTaskIds(managed: ManagedSession): Promise<Set<string> | null> {
        try {
            const tasks = await withWorkspaceDeadline(managed.activeBackgroundTasks(), "workflow task list", WORKFLOW_TOOL_TASK_LIST_MS);
            return new Set(tasks.map(task => task.id));
        } catch {
            return null;
        }
    }

    /** Whether `lease` holds the workflow session's native tool session in the current generation (E1b-R1). */
    private holdsWorkflowTools(sessionId: string, lease: WorkflowToolLease): boolean {
        return this.workflowToolHolders.get(sessionId) === lease && lease.generation === this.workflowToolGeneration;
    }

    /**
     * Add a cause to a session's failure barrier, only for the lease that holds the session (E1b-R1); returns the cause.
     * A cause never replaces or lifts another (E1c-R1).
     */
    private raiseWorkflowBarrier(sessionId: string, lease: WorkflowToolLease, error: Error): WorkflowToolBarrier | null {
        if (!this.holdsWorkflowTools(sessionId, lease)) return null;
        const cause: WorkflowToolBarrier = { error, lease };
        let causes = this.workflowExecutorFailures.get(sessionId);
        if (!causes) {
            causes = new Set<WorkflowToolBarrier>();
            this.workflowExecutorFailures.set(sessionId, causes);
        }
        causes.add(cause);
        return cause;
    }

    /** Lift one cause of a session's barrier (E1b-R3, E1c-R1): the barrier stays up while any other cause is there. */
    private liftWorkflowBarrier(sessionId: string, cause: WorkflowToolBarrier | null, why: string): void {
        const causes = this.workflowExecutorFailures.get(sessionId);
        if (cause === null || !causes || !causes.delete(cause)) return;
        if (causes.size === 0) this.workflowExecutorFailures.delete(sessionId);
        emitSessionManagerTrace(sessionId, `workflow tools: a cause lifted: ${why} (${cause.error.message})`);
    }

    /**
     * Work of a lease that outlived its deadline (E1-R2, E1b-R3): the barrier is raised now; when `cleaned` resolves
     * (the work ended and what it made is cleaned up), that barrier is lifted, if it is still the one raised.
     */
    private lateWorkflowWork(sessionId: string, lease: WorkflowToolLease, message: string, cleaned: Promise<void>): void {
        const barrier = this.raiseWorkflowBarrier(sessionId, lease, new Error(message));
        lease.pending += 1;
        void cleaned
            .then(() => this.liftWorkflowBarrier(sessionId, barrier, "its late work ended and was cleaned up"), () => undefined)
            .finally(() => { lease.pending -= 1; });
    }

    /**
     * The sandbox of a Workflow session, for its scripts. A Workflow whose scripts have tools has its tool session open now,
     * so the call of a script uses the same list of tools. A Workflow without tools always uses an empty list. This worker takes
     * the channel only while `step` is the newest attempt.
     */
    async openWorkflowScriptSandbox(sessionId: string, step?: WorkflowStepOfCall): Promise<WorkflowScriptSandbox> {
        const open = this.sessionManagedContexts.get(sessionId);
        const context = open ?? await this.toollessSandboxContext(sessionId);
        const dispatcher = this.toolsSandboxDispatcher!;
        return {
            run: async call => await dispatcher.invoke({
                sessionId, role: "agent", callId: call.callId, turnId: null, sourceCallId: call.callId, name: WORKFLOW_SCRIPT_CALL_NAME,
                arguments: {}, executionClass: "read", checksumOnlyArguments: true, onSend: call.onSend, signal: call.signal,
                catalog: context.catalog, ...(context.definitions ? { definitions: context.definitions } : {}),
                workspace: open ? open.workspace : await this.workflowSandboxFolders(sessionId),
                ...(call.heldLeaseEpoch !== undefined ? { heldLeaseEpoch: call.heldLeaseEpoch } : {}),
                ...(step ? { workflowStep: step } : {}),
            }),
            live: mine => dispatcher.liveWorkflowCalls(sessionId, mine),
            end: (callIds, ownLeaseEpoch) => this.endWorkflowSandboxCalls(sessionId, callIds, { ownLeaseEpoch, ...(step ? { step } : {}) }),
        };
    }

    /** After a run: ends its sandbox calls that `mine` names. Returns those whose end is not proven. */
    async endWorkflowRunSandboxCalls(sessionId: string, mine: (callId: string) => boolean): Promise<readonly string[]> {
        const live = await this.toolsSandboxDispatcher?.liveWorkflowCalls(sessionId, mine) ?? [];
        return live.length === 0 ? [] : (await this.endWorkflowSandboxCalls(sessionId, live)).left;
    }

    /** A command of the shell and a change of a file have their own processes. The calls of a tool server of the image share one. */
    private runsAlone(context: { readonly routingTable?: ToolsSandboxRoutingTable }, toolName: string): boolean {
        return context.routingTable === undefined || context.routingTable.admittedManagedBuiltIns.some(tool => tool.name === toolName);
    }

    /**
     * To end an open call of a tool server can end the server, and with it the call of a parallel script. So this waits until no
     * other call of the scripts runs (`inTurn`: the caller has the turn). A command waits for nobody.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla KillCall
    private async endWorkflowSandboxCalls(sessionId: string, callIds: readonly string[],
        { ownLeaseEpoch, step, inTurn = false }: { ownLeaseEpoch?: number; step?: WorkflowStepOfCall; inTurn?: boolean } = {}): ReturnType<ToolsSandboxDispatcher["endCalls"]> {
        const named = new Set(callIds);
        const context = this.sessionManagedContexts.get(sessionId) ?? await this.toollessSandboxContext(sessionId);
        const share = this.workflowToolShares.get(sessionId);
        return await this.toolsSandboxDispatcher!.endCalls({
            sessionId, which: (call) => named.has(call.callId), catalog: context.catalog, ...(ownLeaseEpoch !== undefined ? { own: { leaseEpoch: ownLeaseEpoch } } : {}), ...(context.workspace ? { workspace: context.workspace } : {}),
            ...(share && !inTurn ? { inTurn: (call, end) => (call.status !== "pending" || this.runsAlone(context, call.toolName) ? end() : workflowToolShareSerially(share, end)) } : {}),
            ...(step ? { workflowStep: step } : {}),
        });
    }

    /**
     * The folders of a Workflow session without an open tool session, as its opening would find them. Each command that can start the
     * pod names them: the pod of a Shared sandbox is for all its sessions.
     */
    private async workflowSandboxFolders(sessionId: string): Promise<ToolsSandboxWorkspace | null | undefined> {
        const { authority } = this.toolsSandboxRuntime!;
        const [stored, creation] = await Promise.all([authority.requireSessionSandboxBinding(sessionId), this.sessionCatalog?.getSessionCreationConfig?.(sessionId)]);
        const sandbox = stored.sandboxId ? await authority.getToolsSandbox(stored.sandboxId) : null;
        const pinned = readWorkflowWorkspace(creation);
        if (!sandbox) return undefined;
        const folders = (homeAway?: ManagedSessionConfig["workspaceHomeAway"]) =>
            this._foldersOfSandbox(sessionId, sandboxBindingView(stored, sandbox), sandbox, pinned?.workspace ?? null, pinned?.defaults ?? null, homeAway);
        return await folders().catch((error) => { const away = homeAwayOf(error); if (!away) throw error; return folders(away); });
    }

    /**
     * The folders that a start of the sandbox would get now. The optional home can be the only one. When it is away, a pod that has it
     * goes on, and another one runs without folders. When it is back, a pod without folders goes on while something holds
     * it, and a Shared one until its next start. Both throw an error that homeAwayOf reads, and the caller asks again with `homeAway`.
     */
    private async _foldersOfSandbox(
        sessionId: string, binding: ToolsSandboxSessionBindingView, sandbox: ToolsSandboxAuthoritySandboxRow, workspace: import("./types.js").SessionWorkspace | null,
        defaults: import("./types.js").WorkspaceDefaultsRecord | null, homeAway: ManagedSessionConfig["workspaceHomeAway"],
    ): Promise<ToolsSandboxWorkspace | null | undefined> {
        const home = binding.kind === "dedicated" && !workspace && defaults?.workingFolder?.required !== true ? defaults?.workingFolder : null;
        const shared = binding.kind === "shared";
        const pod = shared || (home && sandbox.podWorkspace?.workingDirectory?.folder === (home.name ?? "home")) ? sandbox.podWorkspace ?? null : null;
        if (homeAway) {
            if (pod) homeAway.inPod = true;
            return pod;
        }
        const now = await this.toolsSandboxRuntime!.describeWorkspace?.(sessionId, binding, workspace, defaults);
        const runsWithoutFolders = (home || shared) && now && startedWithoutFolders(sandbox);
        if (runsWithoutFolders && (shared || await this.sessionCatalog?.isToolsSandboxBusy?.(sandbox.sandboxId))) {
            throw new ToolsSandboxError({ code: "WORKSPACE_UNAVAILABLE", retryable: true, message: LEFT_OUT_OF_POD, details: { missingHome: "WORKSPACE_UNAVAILABLE" } });
        }
        return now;
    }

    /**
     * The folders that the pod of a session has. An optional one that came back is not in the pod of a Shared sandbox before its
     * next start. A Dedicated pod starts again with the next command, but not while something holds it.
     */
    private async _foldersOfRunningPod(sandbox: ToolsSandboxAuthoritySandboxRow, workspace: ToolsSandboxWorkspace): Promise<ToolsSandboxWorkspace> {
        const startsAgain = sandbox.lifetime === "dedicated"
            && onlyOptionalFoldersDiffer(sandbox.podWorkspace?.revision, workspace.revision)?.back
            && !(await this.sessionCatalog?.isToolsSandboxBusy?.(sandbox.sandboxId));
        return startsAgain ? workspace : foldersOfPod(workspace, sandbox.podWorkspace);
    }

    private async toollessSandboxContext(sessionId: string): Promise<{ catalog: ToolsSandboxCatalog; definitions?: undefined; workspace?: undefined; routingTable?: undefined }> {
        const stored = await this.toolsSandboxRuntime?.authority.requireSessionSandboxBinding(sessionId);
        const sandbox = stored?.sandboxId ? await this.toolsSandboxRuntime!.authority.getToolsSandbox(stored.sandboxId) : null;
        if (!sandbox) {
            throw new ToolsSandboxError({ code: "SANDBOX_BINDING_MISSING", retryable: false, message: `The sandbox of Workflow session "${sessionId}" is missing.` });
        }
        return { catalog: { ref: buildToolsSandboxCatalogRef(sandbox.profileId, sandbox.profileRevision, "agent"), digest: computeToolsSandboxCatalogDigest([]), tools: [] } };
    }

    /** The native tool session of a workflow's share, set up within its deadline (E1-R2). */
    private setUpWorkflowToolShare(sessionId: string, binding: WorkflowToolBinding, step: number, share: WorkflowToolShare)
        : Promise<WorkflowToolSessionReady> {
        return withinDeadline(this.setUpWorkflowToolSession(sessionId, binding, step, share.lease), "workflow tool setup", this.workflowToolSetupDeadlineMs,
            late => {
                // A late setup may leave a native session or a folder hold behind: the workflow's tools wait for recovery,
                // and what it made is torn down when it ends (a setup that fails cleans up after itself).
                share.late = true;
                this.lateWorkflowWork(sessionId, share.lease, "A workflow tool setup did not finish in time.",
                    late.then(ready => this.tearDownWorkflowToolSession(sessionId, ready.managed, ready.workerNodeId, share.lease), () => undefined));
            });
    }

    /** One owner of a share closes; the last one tears the native session down, and a later share waits for that. */
    private async releaseWorkflowToolShare(sessionId: string, share: WorkflowToolShare): Promise<void> {
        share.owners -= 1;
        if (share.owners > 0) return;
        if (this.workflowToolShares.get(sessionId) === share) this.workflowToolShares.delete(sessionId);
        share.drained?.();
        const teardown = (async () => {
            const ready = await share.ready.catch(() => null);
            // A late setup's session is torn down by its own end (setUpWorkflowToolShare).
            if (ready) await this.tearDownWorkflowToolSession(sessionId, ready.managed, ready.workerNodeId, share.lease);
        })();
        // Only a share of the current generation holds back the next one.
        if (share.lease.generation === this.workflowToolGeneration) this.workflowToolTeardowns.set(sessionId, teardown);
        try {
            await teardown;
        } finally {
            if (this.workflowToolTeardowns.get(sessionId) === teardown) this.workflowToolTeardowns.delete(sessionId);
        }
    }

    /** The native tool session of a workflow: authority, attached workspace, managed session and its tools. */
    private async setUpWorkflowToolSession(sessionId: string, binding: WorkflowToolBinding, step: number, lease: WorkflowToolLease)
        : Promise<WorkflowToolSessionReady> {
        await this.authorizeWorkflowTools(sessionId, binding);
        let config: ManagedSessionConfig = structuredClone(binding.config);
        config.workflowInsideWorkflow = true;
        const pinned = binding.workspace ? structuredClone(binding.workspace) : null;
        if (pinned) config = pinWorkflowWorkspaceConfig(config, pinned);
        const row = await this.sessionCatalog!.getSession(sessionId);
        const workerNodeId = this.workspaceWorkerNodeId ?? os.hostname();
        let managed: ManagedSession | undefined;
        try {
            const authority = this.toolsSandboxRuntime?.authority;
            // The kind decides the folders and their sandbox tag. A row without a kind asks the binding; a Worker row costs no read.
            const kind = row?.toolsSandboxKind ?? (await authority?.requireSessionSandboxBinding?.(sessionId).catch((error: any) => {
                throw new Error(`WORKSPACE_UNAVAILABLE: the sandbox kind of session "${sessionId}" could not be read (${error?.message ?? error}), so its folders were not opened; retry`);
            }))?.kind;
            const folders = await foldersOfSession({
                sessionId,
                row: { ...row, ...(kind ? { toolsSandboxKind: kind } : {}) },
                workspace: config.workspace,
                saved: pinned ? config.workspaceDefaults ?? null : null,
                provider: this.workspaceProvider,
                sandboxOf: () => sandboxOfSession(this.sessionCatalog, sessionId),
                trace: (message) => emitSessionManagerTrace(sessionId, `workflow tools: ${message}`),
            });
            if (folders.homeAway) config.workspaceHomeAway = folders.homeAway;
            if (folders.workspace) {
                if (!row) throw new Error(`WORKSPACE_UNAVAILABLE: session "${sessionId}" could not be read, so its folders were not opened; retry`);
                const attached = await attachSessionFolders({ ...folders, workspace: folders.workspace }, {
                    provider: this.workspaceProvider, sessionId,
                    row: { ...row, rootSessionId: row.rootSessionId ?? binding.parentSessionId, ...(kind ? { toolsSandboxKind: kind } : {}) },
                    revision: 1, workerNodeId, turnIndex: step,
                    onAttach: (request) => this.holdWorkspaceFolders(sessionId, [heldFolderOf(request)]),
                });
                if (!attached.ok) {
                    throw new Error(attached.extra === undefined || attached.never ? `${attached.code}: ${attached.message}` : "A required captured workflow workspace folder is unavailable.");
                }
                if (attached.attach) {
                    // A script has no agent that could use the agents, skills and instructions of its folders.
                    const { adopt: _adopt, repo: _repo, home: _home, ...attach } = attached.attach;
                    config.workspaceAttach = attach;
                }
                // As before on the Worker: the release of these folders names the Workflow's session, not its root.
                if (config.workspaceAttach && (!kind || kind === "null")) delete config.workspaceAttach.rootSessionId;
            }
            managed = await this.getOrCreate(sessionId, config, { turnIndex: 0, workflowTools: binding });
            const overrides = createScriptSessionTools({ sessionId, catalog: this.sessionCatalog!, duroxideClient: this._duroxideClient });
            // D3/D5: the script's canvas bridge. The Workflow is the writer, and a script must name its target (D1).
            const controlToolBridge = createCanvasOperations({
                catalog: this.sessionCatalog, artifactStore: this.artifactStore, factStore: null,
                writerSessionId: sessionId, workerNodeId, agentIdentity: null, mode: "script",
            });
            await managed.prepareWorkflowTools(new Set(binding.tools.map(tool => tool.name)), overrides, { controlToolBridge });
            return { managed, workerNodeId };
        } catch (error) {
            await this.tearDownWorkflowToolSession(sessionId, managed, workerNodeId, lease).catch(() => undefined);
            throw error;
        }
    }

    /**
     * Stop the native session's background work, disconnect it, then release its folders. Any failure, including a
     * folder release that fails or is late (VR-2), blocks the workflow's tools until recovery: work or folders may
     * remain. A lease that no longer holds the session (E1b-R1) stops and disconnects only its own handle, never the
     * session's current one, and removes, releases and raises nothing for the session. A teardown that succeeds ends
     * the lease's hold.
     */
    private async tearDownWorkflowToolSession(sessionId: string, managed: ManagedSession | undefined, workerNodeId: string,
        lease: WorkflowToolLease): Promise<void> {
        lease.pending += 1;
        try {
            const own = managed !== undefined && (this.holdsWorkflowTools(sessionId, lease) || this.sessions.get(sessionId) !== managed) ? managed : undefined;
            const errors: unknown[] = [];
            if (own) {
                try { await cancelBackgroundTasksWithin(own, "workflow task cancel"); }
                catch (error) { errors.push(error); }
                // The wait is armed before destroy() runs: a kill at the handle's close runs inside it, on the same
                // deadline, so the two never take more than one budget (review C11).
                const deadline = Date.now() + WORKSPACE_RELEASE_DEADLINE_MS;
                try { await withWorkspaceDeadline(Promise.resolve().then(() => own.destroy({ deadline })), "workflow disconnect"); }
                catch (error) { errors.push(error); }
            }
            if (errors.length) {
                const error = new AggregateError(errors, errors.map(item => normalizeError(item).message).join("; "));
                // Retain the folder hold and block further states until recovery proves tasks stopped.
                this.raiseWorkflowBarrier(sessionId, lease, error);
                throw error;
            }
            if (!this.holdsWorkflowTools(sessionId, lease)) return;
            this._forgetWarmSession(sessionId);
            let released: { released: boolean; detail?: string };
            try {
                released = await withWorkspaceDeadline(this.releaseWorkspace(sessionId, { reason: "workflow_state_finished", workerNodeId }), "workflow folder release");
            } catch (error) {
                const failure = normalizeError(error);
                this.raiseWorkflowBarrier(sessionId, lease, failure);
                throw failure;
            }
            if (released.detail && released.released) {
                const failure = new Error(released.detail);
                this.raiseWorkflowBarrier(sessionId, lease, failure);
                throw failure;
            }
            if (this.workflowToolHolders.get(sessionId) === lease) this.workflowToolHolders.delete(sessionId);
        } finally {
            lease.pending -= 1;
        }
    }

    /** The fact tools a session gets. */
    private _createSessionFactTools(opts: { agentIdentity?: string; isCrawler: boolean; factsDisabled?: boolean }): Tool<any>[] {
        const factStore = this.factStore;
        if (!factStore) return [];
        return createFactTools({
            factStore,
            factsDisabled: opts.factsDisabled === true,
            reservedFactPrefixes: this.workerDefaults?.reservedFactPrefixes ?? null,
            getLineageSessionIds: this._getLineageSessionIds ?? undefined,
            agentIdentity: opts.agentIdentity,
            // bulk_store_facts reads its records from (and writes its failure
            // artifact to) the artifact store, so fact bytes never ride the
            // model's context.
            artifactStore: this.artifactStore ?? null,
            // Identity sessions: tree checks on foreign session ids and identity facts.
            catalog: this.sessionCatalog ?? null,
            isCrawler: opts.isCrawler,
            // Enhanced tools light up only when the store is an EnhancedFactStore.
            // Pass it when EITHER capability is present: search powers
            // facts_search / facts_similar / search_skills; embedder powers the
            // facts-manager-only `manage_embedder` control tool. The tools
            // themselves gate on the specific capability they need.
            enhancedFactStore: isEnhancedFactStore(factStore)
                && (factStore.capabilities.search || factStore.capabilities.embedder)
                ? factStore
                : undefined,
            recordEvent: this.sessionCatalog
                ? async (sid, eventType, data) => {
                    try {
                        await this.sessionCatalog!.recordEvents(sid, [{ eventType, data }]);
                    } catch {
                        // Best-effort — never fail a tool call on telemetry errors.
                    }
                }
                : undefined,
            onSharedIntakeFactStored: this.sessionCatalog && this._duroxideClient
                ? async ({ key, sourceSessionId, agentId }) => {
                    try {
                        const sessions = await this.sessionCatalog!.listSessions();
                        const factsManager = sessions.find((session) => session.agentId === "facts-manager" && session.state !== "failed" && session.state !== "cancelled");
                        if (!factsManager) return;
                        const payload = {
                            type: "facts.intake_written",
                            key,
                            sourceSessionId,
                            agentId,
                            createdAt: new Date().toISOString(),
                        };
                        await this._duroxideClient.enqueueEvent(
                            `session-${factsManager.sessionId}`,
                            "messages",
                            // FU-9: the runtime's wake, never merged with a person's words.
                            JSON.stringify({ prompt: `[FACTS_INTAKE ${JSON.stringify(payload)}]`, sender: systemSender("facts intake") }),
                        );
                    } catch {
                        // Best-effort wake-up; the 6h maintenance pass is the fallback.
                    }
                }
                : undefined,
        });
    }

    /** The graph tools a session gets, or none without a graph store. Shared like the fact tools. */
    private _createSessionGraphTools(opts: { agentIdentity?: string; isCrawler: boolean; factsDisabled?: boolean }): Tool<any>[] {
        const factStore = this.factStore;
        if (!this.graphStore || !factStore) return [];
        return createGraphTools({
            graphStore: this.graphStore,
            factStore,
            factsDisabled: opts.factsDisabled === true,
            reservedFactPrefixes: this.workerDefaults?.reservedFactPrefixes ?? null,
            agentIdentity: opts.agentIdentity,
            isCrawler: opts.isCrawler,
            agentId: opts.agentIdentity,
            catalog: this.sessionCatalog ?? null,
            // Graph reads use the SAME lineage visibility as read_facts. The
            // tuner branch inside createGraphTools forces unrestricted; for
            // everyone else this resolves their granted lineage sessions.
            resolveAccess: this._getLineageSessionIds
                ? async (sessionId: string | undefined) => {
                    if (!sessionId) return { readerSessionId: null, grantedSessionIds: [] };
                    const raw = await this._getLineageSessionIds!(sessionId);
                    const granted = [...new Set((raw || []).filter((sid) => Boolean(sid) && sid !== sessionId))];
                    return { readerSessionId: sessionId, grantedSessionIds: granted };
                }
                : undefined,
            recordEvent: this.sessionCatalog
                ? async (sid, eventType, data) => {
                    try {
                        await this.sessionCatalog!.recordEvents(sid, [{ eventType, data }]);
                    } catch {
                        // Best-effort telemetry.
                    }
                }
                : undefined,
        });
    }

    /**
     * Resolve tools from per-session config + worker-level registry.
     * Per-session tools take precedence over registry tools with the same name.
     *
     * `preferredPackageId` is the package copy this session's bound agent
     * resolved to. On a tool-name collision between two enabled packages
     * (scope shadowing publishes the same tool name twice), the session gets
     * ITS copy's handler instead of whichever package loaded last. Deployment
     * (static) tools still win every collision.
     */
    private _resolveTools(
        storedConfig: ManagedSessionConfig | undefined,
        serializableConfig: SerializableSessionConfig,
        preferredPackageId?: string | null,
    ): Tool<any>[] {
        const registryTools: Tool<any>[] = [];
        const packageTools = preferredPackageId
            ? this.packageToolRegistry?.get(preferredPackageId)
            : undefined;
        if (serializableConfig.toolNames?.length) {
            for (const name of serializableConfig.toolNames) {
                const staticTool = this.staticToolNames?.has(name)
                    ? this.toolRegistry.get(name)
                    : undefined;
                const packageTool = packageTools?.get(name);
                if (!staticTool && !packageTool && this.packageToolNames.has(name)) {
                    if (serializableConfig.detachedPackageToolPolicy === "drop") continue;
                    if (serializableConfig.detachedPackageToolPolicy === "reject" || preferredPackageId) {
                        throw new PackageToolBindingError(name);
                    }
                }
                const tool = staticTool ?? packageTool ?? this.toolRegistry.get(name);
                if (tool) registryTools.push(tool);
            }
        }

        const storedTools = (storedConfig?.tools ?? []).filter((tool) => {
            const name = String((tool as any)?.name || "");
            if (!name || this.staticToolNames?.has(name) || !this.packageToolNames.has(name)) return true;
            // An explicitly supplied package handler follows the current package
            // copy, never a stale object retained by the caller across a reload.
            if (packageTools?.has(name) && serializableConfig.toolNames?.includes(name)) return true;
            if (serializableConfig.detachedPackageToolPolicy === "drop") return false;
            if (serializableConfig.detachedPackageToolPolicy === "reject" || preferredPackageId) {
                throw new PackageToolBindingError(name);
            }
            return true;
        }).map((tool) => {
            const name = String((tool as any)?.name || "");
            return this.staticToolNames?.has(name) ? tool : packageTools?.get(name) ?? tool;
        });

        const combined = [
            ...storedTools,
            ...registryTools,
        ];

        // Deduplicate by name — per-session tools take precedence
        const seen = new Set<string>();
        const deduped: Tool<any>[] = [];
        for (const tool of combined) {
            const name = (tool as any).name;
            if (!seen.has(name)) {
                seen.add(name);
                deduped.push(tool);
            }
        }
        return deduped;
    }

    /**
     * The Copilot integration id of a model's type, with that type's id: empty
     * for a model whose type sets none, null when the model does not resolve.
     * Never throws.
     */
    private _copilotIntegrationFor(model?: string): { id?: string; typeId?: string } | null {
        try {
            const resolved = model ? this.workerDefaults.modelProviders?.resolve(model) : undefined;
            if (!resolved) return null;
            if (resolved.type !== "github" || !resolved.copilotIntegrationId) return {};
            return { id: resolved.copilotIntegrationId, typeId: resolved.copilotIntegrationTypeId };
        } catch {
            return null;
        }
    }

    /**
     * Resolve the provider config for a given model.
     * Prefers ModelProviderRegistry, falls back to legacy single provider.
     */
    private _resolveProviderConfig(model?: string): Record<string, any> {
        // 1. Try the multi-provider registry
        const registry = this.workerDefaults.modelProviders;
        if (registry) {
            const resolved = registry.resolve(model);
            if (resolved) {
                if (resolved.type === "github") {
                    // GitHub provider — no SDK provider needed, uses gitHubToken on the client
                    return {};
                }
                if (resolved.sdkProvider) {
                    return { providerId: resolved.providerId, provider: attachWorkloadIdentity(resolved) };
                }
            }
            if (model && (model.includes(":") || registry.getDescriptor(model))) {
                throw new Error(`Model provider for "${model}" has no usable credential or endpoint.`);
            }
        }

        // 2. Fall back to legacy single provider
        const p = this.workerDefaults.provider;
        if (!p) return {};

        // For Azure, dynamically construct deployment URL
        if (p.type === "azure" && model && !p.baseUrl.includes("/deployments/")) {
            return {
                provider: {
                    ...p,
                    baseUrl: `${p.baseUrl.replace(/\/+$/, "")}/deployments/${model}`,
                },
            };
        }
        return { provider: p };
    }

    /**
     * Build the final system message from:
     * 1. embedded PilotSwarm framework base
     * 2. app-level default instructions
     * 3. bound agent prompt (for named/system sessions)
     * 4. caller/runtime context
     */
    /**
     * Fingerprint one dynamic section of the composed system message and
     * record a `session.prompt_sections` event when it differs from the last
     * compose for this session. Returns the content unchanged so it can wrap
     * a section action's return. Best-effort: a CMS write failure is logged
     * and never fails the compose.
     */
    private _notePromptSection(sessionId: string, section: string, content: string): string {
        try {
            const sha = createHash("sha1").update(content).digest("hex").slice(0, 12);
            const chars = content.length;
            const seen = this.promptSectionDigests.get(sessionId) ?? {};
            const prev = seen[section];
            if (!prev || prev.sha !== sha) {
                seen[section] = { sha, chars };
                this.promptSectionDigests.set(sessionId, seen);
                if (this.sessionCatalog) {
                    void this.sessionCatalog.recordEvents(sessionId, [{
                        eventType: "session.prompt_sections",
                        data: {
                            section,
                            sha,
                            chars,
                            ...(prev ? { previousSha: prev.sha, previousChars: prev.chars, delta: chars - prev.chars } : { first: true }),
                        },
                    }]).catch((err: any) => {
                        console.error(`[session-manager] prompt_sections event failed session=${sessionId}: ${err?.message ?? err}`);
                    });
                }
            }
        } catch (err: any) {
            console.error(`[session-manager] prompt_sections fingerprint failed session=${sessionId}: ${err?.message ?? err}`);
        }
        return content;
    }

    private _buildKnowledgeToolInstructionsSection(sessionId: string, agentIdentity?: string,
        config?: { identityRestricted?: boolean; identityTreeFacts?: boolean }): SectionOverride | undefined {
        if (!this.factStore || agentIdentity === "facts-manager") return undefined;
        // The fact store follows the identity's declared facts in identity sessions; off, their prompt names no knowledge tool.
        if (config?.identityRestricted === true && !identityTreeSettingFlags(config).facts) return undefined;

        // Capability-aware knowledge block (enhancedfactstore 07 §1.5/§1.6). Three
        // independent axes drive the content: enhanced-search facts, whether an
        // embedder is available (semantic), and graph presence. The base path is
        // byte-for-byte today's block.
        const enhancedSearch = isEnhancedFactStore(this.factStore) && this.factStore.capabilities.search;
        const hasEmbedder = isEnhancedFactStore(this.factStore) && this.factStore.capabilities.embedder === true;
        const hasGraph = !!this.graphStore;

        return {
            action: async (currentContent: string) => {
                if (enhancedSearch) {
                    // Enhanced: DROP the capped-50 skills push — the agent pulls
                    // ranked skills via search_skills as needed, so skip the
                    // skills read entirely (includeSkills:false). Open asks still
                    // surface on their small push path, but without the namespace
                    // rules (the enhanced block owns them, avoiding duplication).
                    // The semantic wording is gated on an actual embedder: with
                    // search-only/lexical-degrade, the block must not promise
                    // semantic recall.
                    const knowledgeIndex = await loadKnowledgeIndexFromFactStore(this.factStore!, 50, { includeSkills: false });
                    const { askBlock } = buildKnowledgePromptBlocks(knowledgeIndex, { includeNamespaceRules: false });
                    const enhancedBlock = buildEnhancedRetrievalPromptBlock({ semantic: hasEmbedder });
                    const graphBlock = hasGraph ? buildGraphReaderPromptBlock({ semanticSeed: hasEmbedder }) : undefined;
                    return this._notePromptSection(sessionId, "tool_instructions",
                        mergePromptSections([currentContent, askBlock, enhancedBlock, graphBlock]) ?? currentContent);
                }
                // Base store: today's block unchanged (skills + asks push). When a
                // graph is configured on a base-facts deployment, add the graph
                // read block too (no semantic-seed sentence).
                const knowledgeIndex = await loadKnowledgeIndexFromFactStore(this.factStore!, 50);
                const { askBlock, skillBlock } = buildKnowledgePromptBlocks(knowledgeIndex);
                const graphBlock = hasGraph ? buildGraphReaderPromptBlock({ semanticSeed: false }) : undefined;
                return this._notePromptSection(sessionId, "tool_instructions",
                    mergePromptSections([currentContent, askBlock, skillBlock, graphBlock]) ?? currentContent);
            },
        };
    }

    private _buildLastInstructionsSection(
        sessionId: string,
        initialConfig: ManagedSessionConfig,
        initialAgentCopy: AgentCopyEntry | null,
    ): SectionOverride {
        return {
            action: async (currentContent: string) => {
                const latest = this.sessionConfigs.get(sessionId) ?? initialConfig;
                const runtimeContext = extractPromptContent(latest.systemMessage);
                // Follow the same per-turn snapshot as tools/MCP/descriptor.
                // Re-selecting by bare name here could both defeat an explicit
                // shared-package pin and adopt refreshed instructions mid-turn.
                const activeAgentCopy = (this.sessionAgentCopies.has(sessionId)
                    ? this.sessionAgentCopies.get(sessionId)
                    : initialAgentCopy);
                const canReadDisk = latest.canReadWorkerDisk !== false;
                const activeAgentPrompt = latest.baseAgentPolicy?.version === "v2"
                    ? (activeAgentCopy?.baseV2Prompt !== undefined
                        ? (canReadDisk
                            ? activeAgentCopy.baseV2Prompt
                            : (activeAgentCopy.baseV2PromptWithoutSkillDirs ?? activeAgentCopy.baseV2Prompt))
                        : (canReadDisk
                            ? activeAgentCopy?.prompt
                            : (activeAgentCopy?.promptWithoutSkillDirs ?? activeAgentCopy?.prompt)))
                    : (canReadDisk
                        ? activeAgentCopy?.prompt
                        : (activeAgentCopy?.promptWithoutSkillDirs ?? activeAgentCopy?.prompt));
                // Orchestration ≥1.0.71 delivers the per-turn note inside the
                // user turn (see prompt-system-context.ts) and flags it. For
                // those turns the note must NOT land here: this section is
                // part of the system message, and a note that changes every
                // wake-up rewrote the request prefix and lost the provider
                // cache. ≤1.0.70 turns carry no flag and keep the old path.
                // The private half of progressive discovery. The fleet-wide
                // index is baked into the framework base prompt at plugin
                // load (worker.ts `_composeSkillsIndex`), which is shared by
                // every session and so cannot name one person's private
                // skills. Those are listed here instead, for the owner's own
                // sessions only. Stable for the life of the session — it
                // changes when its owner republishes a package, not per turn
                // — so it does not disturb the prompt prefix.
                const ownSkillsIndex = latest.baseAgentPolicy?.version === "v2"
                    ? latest.baseV2CapabilityIndex
                    : await this._ownerSkillsIndexSection(sessionId);
                // The agent copy has a variant without skill folders only when a preloaded skill has files.
                const preloadedSkillHasFiles = latest.baseAgentPolicy?.version === "v2" && activeAgentCopy?.baseV2Prompt !== undefined
                    ? activeAgentCopy.baseV2PromptWithoutSkillDirs !== undefined
                    : activeAgentCopy?.promptWithoutSkillDirs !== undefined;
                const overlay = mergePromptSections([
                    activeAgentPrompt,
                    latest.isManagedToolsSandbox === true && preloadedSkillHasFiles ? PRELOADED_SKILL_FILES_IN_SANDBOX : undefined,
                    runtimeContext,
                    ownSkillsIndex,
                    latest.systemContextInPrompt ? undefined : latest.turnSystemPrompt,
                    // The SDK ignores sibling `content` when `action` is a
                    // transform callback. Include worker guidance in the actual
                    // rendered section, using the current session policy.
                    latest.nativeSubagents === "sync"
                        ? (latest.sandboxNativeTasks ? sandboxNativeTaskGuidance(latest.sandboxNativeTasks) ?? undefined
                            : nativeSubagentGuidance(latest.nativeTaskAccess, latest.baseAgentPolicy?.version))
                        : undefined,
                ]);
                return this._notePromptSection(sessionId, "last_instructions",
                    mergePromptSections([currentContent, overlay]) ?? currentContent);
            },
        };
    }

    /**
     * The session owner's identity key for agent-copy shadowing, or null when
     * the session is ownerless/system or the owner is unreadable (fail-safe:
     * no key means no user-scope copy applies, never the wrong one).
     * Rides the inspect-viewer TTL cache — one CMS read per session per TTL.
     */
    private async _sessionAgentOwnerKey(sessionId: string): Promise<string | null> {
        try {
            const viewer = await this._resolveInspectViewer(sessionId);
            if (!viewer?.provider || !viewer?.subject || viewer.isSystemPrincipal) return null;
            return agentOwnerKey({ provider: viewer.provider, subject: viewer.subject });
        } catch {
            return null;
        }
    }

    /**
     * Who the inspect tools act as, for one session.
     *
     * Cached for INSPECT_VIEWER_TTL_MS, not for the session's life: a
     * privilege value must be able to go stale DOWNWARD promptly. Captured at
     * creation, it would let a demoted admin keep fleet-wide reach for as long
     * as they kept a session open; on a short TTL the worst case is bounded by
     * the TTL. The bound is the point, so it is a named constant, not a magic
     * number buried in a call.
     *
     * ADMIN COMES FROM THE USERS TABLE, not from a token. A worker holds an
     * owner and never sees a request — cron firings, sub-agent turns, crash
     * recovery and replay all run turns with no HTTP request behind them at
     * all — so the portal records the role it authenticated with
     * (`cms_set_user_role`, migration 0042) and the worker reads that
     * observation here.
     *
     * Two ways it fails closed, both deliberate:
     *   - No recorded role (never signed in, unknown principal, read failure)
     *     is plain user, never admin.
     *   - A role older than ROLE_MAX_AGE_MS is discarded. An observation that
     *     nothing has re-confirmed in half a day is not evidence of current
     *     privilege.
     */
    /**
     * Who the provider tools act as.
     *
     * The cluster Token Manager is machinery and acts with cluster
     * authority. Every other holder — the personal Token Manager anyone can
     * run — acts as the SESSION'S OWNER, and the database decides the rest:
     * the tool list is identical either way, which is the whole point of
     * putting authority in SQL rather than in a tool registry.
     */
    private async _resolveProviderViewer(
        sessionId: string, agentIdentity?: string,
    ): Promise<{ userId: number | null; isAdmin: boolean; adminScope?: AdminScope }> {
        try {
            const viewer = await this._resolveInspectViewer(sessionId);
            // A package name is not a service identity. Only catalog-classified
            // system sessions may take the built-in Token Manager's authority.
            if (agentIdentity === "token-manager" && viewer.isSystemSession) return { userId: null, isAdmin: true };
            if (viewer.isSystemPrincipal) return { userId: null, isAdmin: true };
            if (!viewer.provider || !viewer.subject) return { userId: null, isAdmin: false };
            const userId = await this.sessionCatalog?.providers?.lookupUserId({
                provider: viewer.provider, subject: viewer.subject,
            }) ?? null;
            return { userId, isAdmin: viewer.isAdmin === true, adminScope: viewer.adminScope };
        } catch {
            // Fail closed: a viewer with no id and no role can read the
            // shared providers and change nothing.
            return { userId: null, isAdmin: false };
        }
    }

    private async _resolveInspectViewer(sessionId: string): Promise<InspectViewer> {
        const cached = SessionManager._inspectViewerCache.get(sessionId);
        if (cached && Date.now() - cached.at < INSPECT_VIEWER_TTL_MS) {
            return { ...cached.viewer, adminScope: cached.viewer.isSystemSession ? "unrestricted" : this.adminScope };
        }

        let viewer: InspectViewer = NO_VIEWER;
        try {
            const row = await this.sessionCatalog?.getSession(sessionId);
            const owner = row?.owner;
            if (owner?.provider && owner?.subject) {
                const isSystemPrincipal = owner.provider === SYSTEM_USER_PRINCIPAL.provider
                    && owner.subject === SYSTEM_USER_PRINCIPAL.subject;
                viewer = {
                    provider: owner.provider,
                    subject: owner.subject,
                    isSystemSession: row?.isSystem === true,
                    adminScope: row?.isSystem ? "unrestricted" : this.adminScope,
                    // The System principal already reaches everything through
                    // isSystemPrincipal; asking the users table about it would
                    // only add a query whose answer changes nothing.
                    isAdmin: isSystemPrincipal ? false : await this._resolveOwnerIsAdmin(owner),
                    isSystemPrincipal,
                };
            } else if (row?.isSystem) {
                // Ownerless platform sessions act as the System principal, the
                // same way they already do for credential resolution.
                viewer = { provider: "system", subject: "system", isAdmin: false, isSystemPrincipal: true, isSystemSession: true, adminScope: "unrestricted" };
            }
        } catch {
            // Fail closed: NO_VIEWER reads nothing.
            viewer = NO_VIEWER;
        }
        SessionManager._cacheInspectViewer(sessionId, viewer);
        return viewer;
    }

    /**
     * Store a resolved viewer, sweeping expired entries first when the map has
     * grown past the sweep threshold. Expiry is by the same TTL the read path
     * enforces, so a swept entry could never have been served anyway.
     */
    private static _cacheInspectViewer(sessionId: string, viewer: InspectViewer): void {
        const now = Date.now();
        if (SessionManager._inspectViewerCache.size >= SessionManager.INSPECT_VIEWER_CACHE_SWEEP_AT) {
            for (const [id, entry] of SessionManager._inspectViewerCache) {
                if (now - entry.at >= INSPECT_VIEWER_TTL_MS) SessionManager._inspectViewerCache.delete(id);
            }
            // Everything was live (a genuinely huge concurrent working set).
            // Drop it all rather than grow without bound; the cost is one
            // re-resolution per session, never a wrong answer.
            if (SessionManager._inspectViewerCache.size >= SessionManager.INSPECT_VIEWER_CACHE_SWEEP_AT) {
                SessionManager._inspectViewerCache.clear();
            }
        }
        SessionManager._inspectViewerCache.set(sessionId, { at: now, viewer });
    }

    /**
     * Is this owner currently an administrator, per the last role the portal
     * observed for them?
     *
     * The decision itself lives in `evaluateRoleObservation` next to the other
     * shared authz predicates — the same reason `evaluateSessionAccess` moved
     * there in phase A. A security rule with two implementations has one that
     * is wrong.
     */
    private async _resolveOwnerIsAdmin(owner: { provider: string; subject: string }): Promise<boolean> {
        if (typeof this.sessionCatalog?.getUserRole !== "function") return false;
        try {
            const observation = await this.sessionCatalog.getUserRole(owner);
            return evaluateRoleObservation(observation, { principal: owner }).isAdmin;
        } catch {
            // A read failure is not evidence of privilege.
            return false;
        }
    }

    private async _resolveFeatureViewer(sessionId: string): Promise<FeatureViewer> {
        // Never use the inspect-viewer TTL for feature mutations: demotion must
        // apply on the next invocation, including an already-hydrated session.
        const row = await this.sessionCatalog?.getSession(sessionId);
        // CMS deliberately leaves worker-provisioned system sessions ownerless.
        // Their persisted service classification supplies the same identity used
        // by credential and inspect resolution; an agent name grants nothing.
        const principal = row?.owner ?? (row?.isSystem === true ? SYSTEM_USER_PRINCIPAL : null);
        if (!principal?.provider || !principal.subject) throw new FeatureFlagError("FEATURE_FORBIDDEN", "Feature tools require an authenticated session owner", 403);
        const system = row?.isSystem === true && principal.provider === SYSTEM_USER_PRINCIPAL.provider
            && principal.subject === SYSTEM_USER_PRINCIPAL.subject;
        return { principal, isAdmin: system || await this._resolveOwnerIsAdmin(principal) };
    }

    /**
     * A one-line-per-skill index of the private skills this session's owner
     * published, or undefined when there are none. Mirrors the wording of the
     * fleet-wide index so the model treats both the same way.
     */
    private async _ownerSkillsIndexSection(sessionId: string): Promise<string | undefined> {
        const byOwner = this.workerDefaults.ownerScopedSkills;
        if (!byOwner || byOwner.size === 0) return undefined;
        let key: string | null = null;
        try {
            key = await this._sessionAgentOwnerKey(sessionId);
        } catch {
            return undefined;
        }
        if (!key) return undefined;
        const own = byOwner.get(key);
        if (!own || own.length === 0) return undefined;
        return `## Your own skills, available on demand\n\nPublished by you and visible only to your sessions. Call \`load_skill(name)\` when a task matches one; the full instructions come back as the tool result. Load a skill once per session, before the work it covers.\n\n${skillsIndexLines(own)}`;
    }

    /**
     * Sessions whose owns-check found no Workflow Definition and no Workflow on this worker: not read again (Workflows on demand),
     * until a lasting trigger comes (review RLR-F3: the session may own one since).
     */
    private readonly workflowContextOwnsNone = new Set<string>();

    /**
     * Review RLR-F3: sessions a lasting trigger turned Workflows on in whose flag is not saved yet (the save failed or lost
     * every revision check). Each later turn on this worker keeps them on and saves again, without another trigger, until
     * the flag is saved; the trigger itself (a note, a message) may be gone by then.
     */
    private readonly workflowContextPendingOn = new Set<string>();

    /**
     * Workflows on demand: save the session's flag with its capability state, revision-checked; on a lost check the state is
     * read again and the flag set on it (at most three tries), so every other field (selections, receipts, loads) is kept as
     * the latest writer left it. `first`, when given, is the state already read for this turn (the first try uses it).
     * enable_workflows and a lasting trigger both save through here.
     */
    private _isSystemWorkflowManagerSession(info: {
        sessionId?: string | null;
        agentIdentity?: string | null;
        boundAgentName?: string | null;
        agentId?: string | null;
    }): boolean {
        return isSystemWorkflowManagerSession(info);
    }

    private async _saveWorkflowsOn(sessionId: string, read: () => Promise<CapabilityState>, first?: CapabilityState):
        Promise<{ changed: boolean; revision: number }> {
        const existingConfig = this.sessionConfigs.get(sessionId);
        if (this._isSystemWorkflowManagerSession({
            sessionId,
            agentIdentity: existingConfig?.agentIdentity,
            boundAgentName: existingConfig?.boundAgentName,
        })) {
            throw new WorkflowStoreError(
                SYSTEM_WORKFLOW_LOCKED,
                `${SYSTEM_WORKFLOW_LOCKED}: Workflows cannot be turned on in this system manager session.`,
            );
        }
        const catalog = this.sessionCatalog;
        if (!catalog?.saveSessionCapabilities) throw new Error("Durable capability storage is unavailable");
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const state = attempt === 0 && first ? first : await read();
            const next = withWorkflowsOn(state);
            if (next === state) return { changed: false, revision: state.revision };
            if (await catalog.saveSessionCapabilities(sessionId, state.revision, next)) return { changed: true, revision: next.revision };
        }
        throw new Error("Capability revision conflict; try again");
    }

    /**
     * This turn's Workflow context (owner 2026-11-08T16:55Z: Workflows load per session, only when needed).
     *
     * - `none`: the read-only tuner and service sessions (no stub, no tools).
     * - `on`: a frozen 1.0.82 turn (until its continue-as-new); a session manager without durable capability storage (enable_workflows
     *   could not save); a Workflow's own capture; a session inside a Workflow; Agent Smith (it writes Workflows); and, on
     *   demand, the session's saved flag; a trigger from the runTurn activity; a session that owns a Workflow Definition or a
     *   Workflow (a session from before this release). A lasting trigger and an owned Workflow also save the flag, with the
     *   same revision-checked retry as enable_workflows (review RLR-F3). A save that does not commit leaves them on and
     *   pending: every later turn on this worker keeps them on and saves again, until the flag is saved.
     * - `off`: every other session.
     *
     * `onDemand`: the session's context follows its flag and triggers (the rule above after its fixed cases), so it is declared
     * enable_workflows whether they are on or off.
     */
    /**
     * Review LOCK-1: _workflowContextMode's answer when it needs no read or save: the tuner and service sessions (none), a
     * Workflow's own capture, a frozen 1.0.82 turn, and a session manager without durable capability storage (on, not on
     * demand). Null when the session's flag and triggers decide (the async path). Synchronous, so a standalone manager reaches
     * the SDK resume in as many microtasks as before the Workflow context existed.
     */
    private _workflowContextModeFixed(config: ManagedSessionConfig, flags: { restricted: boolean; workflowTools: boolean })
        : { mode: WorkflowContextMode; onDemand: boolean } | null {
        if (flags.restricted) return { mode: "none", onDemand: false };
        const catalog = this.sessionCatalog;
        if (flags.workflowTools || config.workflowMilestoneTurn !== true || !catalog?.getSessionCapabilities || !catalog.saveSessionCapabilities) {
            return { mode: "on", onDemand: false };
        }
        return null;
    }

    private async _workflowContextMode(sessionId: string, config: ManagedSessionConfig, state: CapabilityState,
        flags: { restricted: boolean; manager: boolean; workflowTools: boolean; ownsCheck?: () => Promise<boolean> }): Promise<{ mode: WorkflowContextMode; onDemand: boolean }> {
        if (flags.restricted) return { mode: "none", onDemand: false };
        const catalog = this.sessionCatalog;
        if (flags.workflowTools || config.workflowMilestoneTurn !== true || !catalog?.getSessionCapabilities || !catalog.saveSessionCapabilities) {
            return { mode: "on", onDemand: false };
        }
        if (config.workflowInsideWorkflow === true || config.workflowAgentChild === true || flags.manager) return { mode: "on", onDemand: false };
        const on = { mode: "on" as const, onDemand: true };
        if (state.workflows === true) {
            this.workflowContextPendingOn.delete(sessionId);
            return on;
        }
        // RLR-F3: a lasting trigger, or one whose flag is still pending on this worker, turns them on for good. Either forgets
        // a cached "owns none".
        let lasting = config.workflowContextTrigger === "lasting" || this.workflowContextPendingOn.has(sessionId);
        if (lasting) this.workflowContextOwnsNone.delete(sessionId);
        if (!lasting && flags.ownsCheck && !this.workflowContextOwnsNone.has(sessionId)) {
            try {
                if (await flags.ownsCheck()) lasting = true;
                else this.workflowContextOwnsNone.add(sessionId);
            } catch {
                // Review AS-07: a read that fails proves nothing, so the session stays off this turn (the paragraph and
                // enable_workflows, no Workflow tools or free-use guidance); it is not cached as owning none, so the next
                // turn reads again.
                return { mode: "off", onDemand: true };
            }
        }
        if (!lasting) return { mode: "off", onDemand: true };
        this.workflowContextPendingOn.add(sessionId);
        try {
            await this._saveWorkflowsOn(sessionId, () => catalog.getSessionCapabilities!(sessionId), state);
            this.workflowContextPendingOn.delete(sessionId);
        } catch (error: any) {
            console.warn(`[session-manager] could not save Workflows on for session=${sessionId}; they stay on and the next turn `
                + `saves again: ${error?.message ?? error}`);
        }
        return on;
    }

    private async _baseV2CapabilityOwner(sessionId: string): Promise<{ provider: string; subject: string } | null> {
        try {
            const viewer = await this._resolveInspectViewer(sessionId);
            return viewer?.provider && viewer?.subject && !viewer.isSystemPrincipal
                ? { provider: viewer.provider, subject: viewer.subject } : null;
        } catch {
            return null;
        }
    }

    /** V2 sees every static and owner-authored skill/workflow without loading its body. */
    private _baseV2CapabilityIndexSection(entries: ReturnType<typeof ownedAndStaticCapabilityInventory>): string | undefined {
        if (!entries.length) return undefined;
        const lines = entries.map(item => `- ${item.ownership} ${item.kind} ${JSON.stringify(item.name)} in ${JSON.stringify(item.package)}`
            + (item.description ? ` — ${item.description}` : ""));
        return `## Available workflows and skills (metadata only)\n\nThis complete index includes deployment/static packages and packages published by this session's owner, whether private or shared. Find the current exact reference with \`search_capabilities\`, then load a relevant skill or agent workflow on demand. Other users' shared packages are excluded here; search can disclose their existence, but use one only when the session owner explicitly asks.\n\n${lines.join("\n")}`;
    }

    /**
     * The `load_skill` catalog for ONE session: every shared/deployment skill,
     * plus the private skills from user-scope packages this session's OWNER
     * published. A person's own package reaches their own sessions and nobody
     * else's — the same rule agent copies already follow
     * (`pickAgentCopyForOwner`). Falls back to the shared list alone when the
     * session is ownerless, system-owned, or the owner cannot be read: a
     * failure to identify somebody must never hand out their private skills.
     */
    private async _skillCatalogForSession(sessionId: string, turnOwner?: { provider: string; subject: string } | null): Promise<Array<{ name: string; description: string; prompt: string; dir?: string }>> {
        if (this.sessionConfigs.get(sessionId)?.baseAgentPolicy?.version === "v2") {
            const getSources = this.workerDefaults.getCapabilitySources;
            if (!getSources) return []; // Unknown provenance must not become an automatic V2 skill.
            const owner = turnOwner === undefined ? await this._baseV2CapabilityOwner(sessionId) : turnOwner;
            let sources: CapabilitySource[];
            try { sources = getSources(); } catch { return []; }
            const candidates = sources.filter(source => {
                const relation = capabilityOwnership(source, owner);
                return relation === "static" || relation === "owned";
            }).sort((a, b) => {
                // An owner's private copy outranks their shared copy, then deployment.
                const rank = (source: CapabilitySource) => source.source === "static" ? 2 : source.scope === "user" ? 0 : 1;
                return rank(a) - rank(b) || a.id.localeCompare(b.id);
            });
            const catalog: Array<{ name: string; description: string; prompt: string; dir?: string }> = [];
            const names = new Set<string>();
            for (const source of candidates) for (const artifact of source.artifacts) {
                if (artifact.kind !== "skill" || typeof artifact.body !== "string" || names.has(artifact.name)) continue;
                names.add(artifact.name);
                catalog.push({
                    name: artifact.name,
                    description: artifact.description,
                    prompt: artifact.body,
                    ...(artifact.dir ? { dir: artifact.dir } : {}),
                });
            }
            return catalog;
        }
        const shared = this.workerDefaults.skills ?? [];
        const byOwner = this.workerDefaults.ownerScopedSkills;
        if (!byOwner || byOwner.size === 0) return shared;
        let key: string | null = null;
        try {
            key = await this._sessionAgentOwnerKey(sessionId);
        } catch {
            return shared;
        }
        if (!key) return shared;
        const own = byOwner.get(key);
        if (!own || own.length === 0) return shared;
        // The owner's own copy wins a name collision with a shared skill:
        // they published it for their sessions deliberately.
        const names = new Set(own.map((s) => s.name));
        return [...own, ...shared.filter((s) => !names.has(s.name))];
    }

    private _buildSystemMessage(
        sessionId: string,
        config: ManagedSessionConfig,
        sessionOwnerKey: string | null = null,
        boundAgentCopy: AgentCopyEntry | null = resolveBoundAgentCopy(this.workerDefaults, config, sessionOwnerKey) ?? null,
    ): SystemMessageConfig | undefined {
        // A Base V1 session with Workflows on lists the Workflow skills in its skills index (Base V2's rule: unlisted while off).
        const legacyBase = this.workerDefaults.frameworkBasePrompt ?? this.workerDefaults.systemMessage;
        const base = baseAgentInstructions(config.baseAgentPolicy, (config.workflowContext ?? "on") === "on"
            ? withWorkflowSkillsListed(legacyBase, this.workerDefaults.skills ?? []) : legacyBase);
        // The test_waiting line only with workflow test mode on (spec 16).
        const testMode = workflowTestModeFromEnv();
        // Workflows are always on with the full engine (owner 2026-11-08T08:03Z and 15:30Z): every session's framework base
        // carries the Workflow guidance, trimmed to its rules; the details are in the Workflow skills (owner 16:55Z). A 1.0.83
        // turn (a workflow request turn) is told of clock waits and respond_session_request; every turn can test a
        // revision. A session inside a Workflow receives normal guidance plus WORKFLOW_INSIDE_LIMITS_GUIDANCE (Issue #570).
        // Workflows on demand (owner 16:55Z): while they are off in the session, a short paragraph that names enable_workflows
        // stands in the guidance's place; the read-only tuner and service sessions get neither.
        const requestTurn = config.workflowMilestoneTurn === true;
        const workflowContext = config.workflowContext ?? "on";
        const baseWorkflowText = workflowContext === "on"
            ? workflowSessionGuidance(testMode, { scripts: this.workflowScriptsEnabled, clockWaits: requestTurn, requests: requestTurn })
            : workflowContext === "off" ? WORKFLOW_CONTEXT_STUB : null;
        const workflowText = baseWorkflowText && workflowContext === "on" && config.workflowInsideWorkflow === true
            ? `${baseWorkflowText}\n${WORKFLOW_INSIDE_LIMITS_GUIDANCE}`
            : baseWorkflowText;
        // An owner-bound session has no Workflow tools, and facts and display-only canvases only inside its tree: its base drops those sections and says so plainly.
        const frameworkBase = config.identityRestricted === true
            ? identitySessionBasePrompt([base, workflowText].filter(Boolean).join("\n\n"), config.identityPrincipal,
                { canvas: config.identityTreeCanvas === true, workflows: config.identityTreeWorkflows === true,
                    canvasActions: config.identityTreeCanvasActions === true, ...identityTreeSettingFlags(config) })
            : [base, workflowText].filter(Boolean).join("\n\n");
        const boundAgentName = config.boundAgentName;
        const layerKind = config.promptLayering?.kind ?? (boundAgentName ? "app-agent" : undefined);
        const knowledgeToolInstructions = this._buildKnowledgeToolInstructionsSection(sessionId, config.agentIdentity, config);
        const lastInstructions = this._buildLastInstructionsSection(sessionId, config, boundAgentCopy);
        const additionalSections = knowledgeToolInstructions
            ? { tool_instructions: knowledgeToolInstructions, last_instructions: lastInstructions }
            : { last_instructions: lastInstructions };

        const isPilotSwarmSystemAgent = layerKind === "pilotswarm-system-agent";
        const layerManifest = buildEffectivePromptLayers(this.workerDefaults, config, sessionOwnerKey, boundAgentCopy);

        return composeStructuredSystemMessage({
            frameworkBase,
            appDefault: isPilotSwarmSystemAgent
                ? undefined
                : this.workerDefaults.appDefaultPrompt,
            additionalSections,
            layerManifest: layerManifest.length > 0 ? layerManifest : undefined,
        });
    }
}

/**
 * A message-of-the-day picture taken from an artifact a model names (the motd tools): the source session's file, read only
 * when the viewer may read that session. A Workflow agent's base instructions are refused first (review PRS-001).
 */
export async function readMotdArtifactPicture(
    deps: { artifactStore: import("./session-store.js").ArtifactStore | null | undefined; sessionCatalog: SessionCatalog | null | undefined; adminScope: AdminScope },
    sessionId: string, image: MotdArtifactImage, viewer: MotdViewer): Promise<MotdImageInput> {
    if (!deps.artifactStore || !viewer.principal) throw new MotdError("MOTD_UNAVAILABLE", "Picture artifact storage is unavailable", 503);
    const source = image.sessionId ?? sessionId;
    if (!image.filename || /[/\\]/.test(image.filename)) throw new MotdError("MOTD_INVALID", "Picture filename must be a single path segment");
    // Review PRS-001: a Workflow agent's base instructions are the Workflow owner's only, never a published picture.
    if (isOwnerOnlyArtifact(image.filename)) throw new MotdError("MOTD_FORBIDDEN", ownerOnlyArtifactMessage(image.filename), 403);
    const snapshot = await deps.sessionCatalog!.getSessionAccess(source, viewer.principal);
    // The deployment's admin scope, even for a system agent: a
    // picture is published fleet-wide, so a cluster-scoped admin
    // must not reach a private user session through it. System
    // source sessions stay readable under either scope.
    if (!snapshot || !evaluateSessionAccess("session:read", snapshot, {
        isAdmin: viewer.isAdmin, adminScope: deps.adminScope, systemReadable: systemSessionsReadable(),
    }).allowed) throw new MotdError("MOTD_FORBIDDEN", "Picture source session is not readable", 403);
    const metadata = await deps.artifactStore.statArtifact(source, image.filename);
    if (!metadata) throw new MotdError("MOTD_NOT_FOUND", "Picture artifact not found", 404);
    if (metadata.sizeBytes > MOTD_IMAGE_MAX_BYTES) throw new MotdError("MOTD_INVALID", "A picture must be at most 2 MB");
    const picture = await deps.artifactStore.downloadArtifact(source, image.filename);
    return { base64: picture.body.toString("base64"), contentType: picture.contentType, alt: image.alt };
}
