import { STATIC_REGISTERED_TOOLS_SOURCE_ID, capabilityHash, type CapabilitySource } from "./capability-catalog.js";
import { startToolsSandboxProviders } from "./extension-storage-pg.js";
import { declaredToolIdentities, identityRegistry, isBuiltinToolDefinition, markPackageTool, mcpCanonicalServerId, packageToolOrigin, mcpPublishedBinding, mcpTransportBindingFingerprint, mcpTransportBindingOf, publishMcpToolPolicy, runAsMeRegistered, setMcpPackagesInService, sealIdentityRegistry, toolIdentityInventoryReport, validateToolIdentityDeclarations, type McpTransportBinding, type ToolIdentityInventory } from "./identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "./builtin-tool-names.js";
import { resolveWorkflowCapabilitySnapshot, type WorkflowToolLabels, type WorkflowCapabilitySnapshot } from "./workflow/package-pins.js";
import type { WorkflowToolBinding } from "./workflow/tool-policy.js";
import { isWorkflowTestBench } from "./workflow/test-bench.js";
import { workflowScriptsEnabledFromEnv } from "./workflow/scripts-gate.js";
import { createWorkflowSandboxScripts } from "./workflow/sandbox-scripts.js";
import { deploymentStepKindPolicy, workflowStepKindPolicyFromEnv, type WorkflowStepKindPolicy } from "./workflow/step-kind-policy.js";
import { assertNoUserSessionSettings } from "./user-session-settings.js";
import { ownerBoundIdentitiesFeatures, registeredIdentityFeatures } from "./identity-features.js";
import { buildRunAsMeEligibilitySnapshot, publishIdentityEligibility, runAsMeEligibility, RUN_AS_ME_WORKER_CHECK, type RunAsMeAgentDef, type RunAsMeCatalogEntry, type RunAsMeEligibility, type RunAsMeEligibilityOptions, type RunAsMeEligibilitySnapshot } from "./identity-eligibility.js";
import { skillsIndexLine, skillsIndexSection, WORKFLOW_SKILLS_DIR, WORKFLOW_TEST_MODE_SKILLS_DIR } from "./workflow/guidance.js";
import { workflowTestModeFromEnv } from "./workflow/test-mode-switch.js";
import { AGENT_HANDOFF_CAPABILITY, SIGNALS_CAPABILITY, TURN_CONTROL_CAPABILITY, WORKSPACE_CAPABILITY } from "./activity-routing.js";
import { resolveNativeSubagents } from "./native-subagents.js";
import { parseCopilotSdkVersionEnv } from "./copilot-sdk-version.js";
import { trackDuroxideRuntime, untrackDuroxideRuntime } from "./duroxide-metrics.js";
import { FeatureFlagCache } from "./feature-flag-cache.js";
import { SessionManager, packageAgentKey, agentOwnerKey, DEFAULT_COPILOT_CLIENT_IDLE_STOP_MS, type AgentCopyEntry, type AgentPromptEntry } from "./session-manager.js";
import { oomScorePreferenceWarning, parseOomScoreAdj, readOwnOomScoreAdj } from "./oom-score.js";
import { loadAdminScope, ADMIN_SCOPE_POLICY_VERSION } from "../api/src/admin-scope.js";
import { SessionBlobStore, createSessionBlobStore } from "./blob-store.js";
import { FilesystemArtifactStore, FilesystemSessionStore, type ArtifactStore, type SessionStateStore } from "./session-store.js";
import { registerActivities } from "./session-proxy.js";
import {
    DURABLE_SESSION_ORCHESTRATION_NAME,
    DURABLE_SESSION_ORCHESTRATION_REGISTRY,
    DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS,
    createRetiredOrchestrationSentinel,
} from "./orchestration-registry.js";
import { PgSessionCatalog, resolveEffectiveSpawnOwner, WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY } from "./cms.js";
import { createAgentDiscoveryTool } from "./agent-discovery.js";
import type { AgentPackageInstallEntry, SessionCatalog } from "./cms.js";
import { TurnControlHub } from "./turn-control.js";
import { loadAgentFiles, validateAgentDefinition } from "./agent-loader.js";
import { composeDeclaredSkillsPrompt, loadSkillsSync, type Skill } from "./skills.js";
import {
    isReservedSystemAgentId,
    isReservedSystemAgentName,
    resolveSystemAgentSessionPlans,
    startSystemAgents,
} from "./system-agents.js";
import { firstRuntimeModel } from "./provider-catalog.js";
import { createDecisionProvider } from "./decision-provider.js";
import { loadMcpConfig, mcpAllowlistAdmits, mcpCredentialTarget, mcpServerIdentities, type McpAllowlistAgent } from "./mcp-loader.js";

import { createModelProvidersReloader, type ModelProviderRegistry } from "./model-providers.js";
import { createArtifactTools } from "./artifact-tools.js";
import { createDistillerTools } from "./distiller-tools.js";
import { isEnhancedFactStore, PgFactStore, type FactStore } from "./facts-store.js";
import type { GraphStore } from "./graph-store.js";
import { DEFAULT_CMS_SCHEMA, resolveStorageConfig, type StorageConfig } from "./storage-config.js";
import { recordIdentityPlatformRefusal } from "./identity-sessions.js";
import { attachIdentityToolDelegates, createIdentityUserDelegation } from "./identity-user-fetch.js";
import { registerBuiltinDelegatedCredentialProvidersForStartup } from "./identity-providers/index.js";
import type { IdentityUserDelegation } from "./identity-user-fetch.js";
import { createIdentityMcpRelayHost, identityMcpRelaySendFor, type IdentityMcpRelayHost } from "./identity-mcp-relay.js";
import { maybeInstallIdentityRedaction } from "./identity-secret-redaction.js";
import { getDuroxideStorageProvider, getRuntimeStorageProvider } from "./storage-providers.js";
import { createSweeperTools } from "./sweeper-tools.js";
import { createResourceManagerTools } from "./resourcemgr-tools.js";
import { SANDBOX_MANAGER_SESSION_ID, createToolsSandboxCleanupManagerTools, ensureToolsSandboxCleanup } from "./tools-sandbox-cleanup-manager-tools.js";
import { askForEndOfProgram, ToolsSandboxCleanupProcessor, type ToolsSandboxCleanupStore } from "./tools-sandbox-cleanup.js";
import { createToolsSandboxCleanupPassHandler } from "./tools-sandbox-cleanup-pass.js";
import { sanitizeToolsSandboxCleanupError } from "./tools-sandbox-cleanup-sanitize.js";
import { composeSystemPrompt, mergePromptSections } from "./prompt-layering.js";
import { buildSchemaIdentifier } from "./prompt-layers.js";
import { DEFAULT_TURN_TIMEOUT_MS, ManagedSession } from "./managed-session.js";
import { findReservedPackageToolName } from "./reserved-tool-names.js";
import type { Tool } from "@github/copilot-sdk";
import type { PilotSwarmWorkerOptions, ManagedSessionConfig, WorkspaceProvider } from "./types.js";
import {
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    checkToolsSandboxSameRevisionCompatibility,
    toolsSandboxProfileRefusal,
    verifyToolsSandboxProfileRepin,
    type ToolsSandboxCapabilitiesRequest,
    type ToolsSandboxExecutorCapabilities,
    type ToolsSandboxMode,
    type ToolsSandboxProfile,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxProvider,
    type ToolsSandboxToolFamily,
} from "./tools-sandbox.js";
import {
    DEFAULT_DESCRIBE_WORKSPACE_TIMEOUT_MS,
    DEFAULT_PROVIDER_PROBE_TIMEOUT_MS,
    ToolsSandboxProviderRegistry,
    isToolsSandboxRegistryProxy,
    raceWithTimeoutAndSignal,
    type ToolsSandboxProviderRegistryView,
} from "./null-tools-sandbox.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "./tools-sandbox-journal.js";
import { describeWorkspaceForSandbox, normalizeWorkspaceSandboxOwner, refuseUnusableSandboxFolders } from "./tools-sandbox-workspace.js";
import { AdminContributionRegistry } from "./tools-sandbox-admin.js";
import { createBuiltInWorkspaceProvider, hasSandboxFolders } from "./workspace.js";
import type { AgentConfig } from "./agent-loader.js";
import { installAgentPackageEntry, installAgentPackages, loadAgentPackageTools, type InstalledAgentPackage } from "./agent-package-installer.js";
import { parsePinnedAgentPackageId } from "./agent-package-pins.js";
import { registerWorkflow, type SystemWorkflowPassHandler } from "./workflow/runtime.js";
import {
    loadSystemWorkflow,
    SYSTEM_WORKFLOW_DESCRIPTORS,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    type LoadedSystemWorkflow,
} from "./workflow/system-workflows.js";
import { workflowParentNotifier } from "./workflow/parent-delivery.js";
import fs from "node:fs";
import os from "node:os";
import { sweepManagedAdoptionSnapshots } from "./workspace-repo-agents.js";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";

// duroxide is CommonJS — use createRequire for ESM compatibility
import { createRequire } from "node:module";

const __sdkDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { SqliteProvider, Runtime, Client } = require("duroxide");

const DEFAULT_SESSION_STATE_DIR = path.join(os.homedir(), ".copilot", "session-state");
const DEFAULT_ORCHESTRATION_CONCURRENCY = 2;
const DEFAULT_WORKER_CONCURRENCY = 2;
const DEFAULT_DUROXIDE_PG_POOL_MAX = 10;

const EMPTY_EXECUTOR_CAPABILITIES: ToolsSandboxExecutorCapabilities = Object.freeze({
    tools: Object.freeze([]),
    mcpServers: Object.freeze([]),
    supportsScripts: false,
});

/**
 * Resolve managed executor capabilities for a session open or Workflow script check.
 * - Uses typed `provider.getExecutorCapabilities?(request)` without Worker schema
 *   fallback or `programs` derivation. Providers omitting `getExecutorCapabilities`
 *   admit zero built-in tools (`tools: []`, `builtInTools: undefined`).
 * - When `binding.allocationId !== null` (running allocation): queries the pinned
 *   `(profileId, profileRevision, allocationId)` strictly and verifies same-revision
 *   compatibility against `binding.profileSnapshot`.
 * - When `binding.allocationId === null` (stopped / post-ack-loss): resolves the
 *   provider's current available revision of `profileId` and verifies its walls
 *   via the shared `verifyToolsSandboxProfileRepin` verifier — failing closed with
 *   non-retryable `PROFILE_UNAVAILABLE` if unverifiable, incompatible, or removed.
 */
export interface ToolsSandboxSessionOpenCapabilitiesResult {
    readonly capabilities: ToolsSandboxExecutorCapabilities;
    readonly listedProfiles: {
        readonly providerId: string;
        readonly profiles: readonly ToolsSandboxProfile[];
    } | null;
    /** The profile revision that the capabilities belong to. */
    readonly profileRevision: string | null;
    /** What the sandbox pins if it starts with that revision. */
    readonly profileSnapshot: ToolsSandboxProfileSnapshot | null;
}

// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla SendCapabilitiesProbe
export async function resolveToolsSandboxSessionOpenCapabilities(
    provider: ToolsSandboxProvider,
    binding: {
        readonly providerId?: string | null;
        readonly profileId?: string | null;
        readonly profileRevision?: string | null;
        readonly allocationId?: string | null;
        readonly sandboxId?: string | null;
        readonly ownerId?: string | null;
        readonly lifetime?: ToolsSandboxMode | null;
        readonly profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    },
    opts?: {
        readonly toolFamily?: ToolsSandboxToolFamily;
        /** @internal */ probeTimeoutMs?: number;
    },
): Promise<ToolsSandboxSessionOpenCapabilitiesResult> {
    const hasExplicitTimeoutOverride = typeof opts?.probeTimeoutMs === "number"
        && Number.isFinite(opts.probeTimeoutMs)
        && opts.probeTimeoutMs > 0;
    const probeTimeoutMs = hasExplicitTimeoutOverride
        ? Math.max(20, Math.round(opts!.probeTimeoutMs!))
        : DEFAULT_PROVIDER_PROBE_TIMEOUT_MS;
    const alreadyTimedByRegistry = isToolsSandboxRegistryProxy(provider) && !hasExplicitTimeoutOverride;
    const getCapsFn = typeof provider.getExecutorCapabilities === "function"
        ? provider.getExecutorCapabilities.bind(provider)
        : null;
    let listedProfiles: ToolsSandboxSessionOpenCapabilitiesResult["listedProfiles"] = null;

    const callListProfiles = async () => {
        const listed = alreadyTimedByRegistry
            ? await provider.listProfiles()
            : await raceWithTimeoutAndSignal(
                () => provider.listProfiles(),
                {
                    timeoutMs: probeTimeoutMs,
                    makeTimeoutError: () => new ToolsSandboxProviderError({
                        code: "PROVIDER_UNAVAILABLE",
                        retryable: true,
                        message: `ToolsSandbox provider "${binding.providerId ?? provider.id}" listProfiles() timed out after ${probeTimeoutMs} ms.`,
                    }),
                },
            );
        if (Array.isArray(listed)) {
            listedProfiles = { providerId: provider.id, profiles: listed };
        }
        return listed;
    };

    const callProviderCaps = async (
        profileRevision: string,
        allocationId: string | null,
        toolFamily?: ToolsSandboxToolFamily,
    ): Promise<ToolsSandboxExecutorCapabilities | null> => {
        if (!getCapsFn) return null;
        const makeReq = (signal?: AbortSignal): ToolsSandboxCapabilitiesRequest => ({
            providerId: binding.providerId ?? provider.id,
            profileId: binding.profileId ?? "",
            profileRevision,
            ...(allocationId !== null ? { allocationId } : {}),
            ...(toolFamily ? { toolFamily } : {}),
            ...(signal ? { signal } : {}),
            ...(binding.sandboxId ? { sandboxId: binding.sandboxId } : {}),
            ...(binding.ownerId ? { ownerId: binding.ownerId } : {}),
            ...(binding.lifetime ? { lifetime: binding.lifetime } : {}),
        });
        const raw = alreadyTimedByRegistry
            ? await getCapsFn(makeReq())
            : await raceWithTimeoutAndSignal<ToolsSandboxExecutorCapabilities>(
                (childSignal) => getCapsFn(makeReq(childSignal)),
                {
                    timeoutMs: probeTimeoutMs,
                    makeTimeoutError: () => new ToolsSandboxProviderError({
                        code: "PROVIDER_UNAVAILABLE",
                        retryable: true,
                        message: `ToolsSandbox provider "${binding.providerId ?? provider.id}" getExecutorCapabilities() timed out after ${probeTimeoutMs} ms.`,
                    }),
                },
            );
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.tools)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `ToolsSandbox provider "${binding.providerId ?? provider.id}" getExecutorCapabilities() returned a malformed capabilities object.`,
            });
        }
        return raw;
    };

    if (binding.allocationId !== null && binding.allocationId !== undefined) {
        const runningCaps = (await callProviderCaps(
            binding.profileRevision ?? "",
            binding.allocationId,
            opts?.toolFamily,
        )) ?? EMPTY_EXECUTOR_CAPABILITIES;

        if (binding.profileSnapshot) {
            const compat = checkToolsSandboxSameRevisionCompatibility({
                pinned: binding.profileSnapshot,
                candidateCaps: runningCaps,
            });
            if (!compat.compatible) {
                throw toolsSandboxProfileRefusal(binding.profileId ?? "", binding.profileRevision, compat);
            }
        }
        return { capabilities: runningCaps, listedProfiles, profileRevision: binding.profileRevision ?? null, profileSnapshot: binding.profileSnapshot ?? null };
    }

    // No running allocation (stopped / post-ack-loss): resolve current revision of profileId.
    const profiles = await callListProfiles();
    const matchingId = profiles.filter((p) => p.profileId === binding.profileId);
    const exactListed = matchingId.find((p) =>
        p.revision === binding.profileRevision
        && p.available !== false);
    const current = exactListed ?? matchingId.find((p) => p.available !== false);

    if (!current) {
        const providerLabel = binding.providerId ?? provider.id;
        if (matchingId.length > 0) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `Profile "${binding.profileId}" is not available now on provider "${providerLabel}". Try again later; if it stays unavailable, ask the operator.`,
            });
        }
        if (profiles.length > 0 || binding.profileSnapshot) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `Profile "${binding.profileId}" was removed from provider "${providerLabel}"; start a new session (Dedicated) or create a new named sandbox (Shared).`,
            });
        }
        const fallbackCaps = (await callProviderCaps(binding.profileRevision ?? "", null, opts?.toolFamily)) ?? EMPTY_EXECUTOR_CAPABILITIES;
        return { capabilities: fallbackCaps, listedProfiles, profileRevision: binding.profileRevision ?? null, profileSnapshot: binding.profileSnapshot ?? null };
    }

    const currentCaps = await callProviderCaps(current.revision, null, opts?.toolFamily);
    const lifetime: ToolsSandboxMode = binding.lifetime === "shared" ? "shared" : "dedicated";
    const { snapshot } = await verifyToolsSandboxProfileRepin({
        profileId: binding.profileId ?? current.profileId,
        currentRevision: binding.profileRevision,
        lifetime,
        pinnedSnapshot: binding.profileSnapshot,
        candidate: current,
        allProfiles: profiles,
        candidateCaps: currentCaps,
        fetchCaps: (rev) => callProviderCaps(rev, null),
    });

    return { capabilities: currentCaps ?? EMPTY_EXECUTOR_CAPABILITIES, listedProfiles, profileRevision: current.revision, profileSnapshot: snapshot };
}

export async function resolveToolsSandboxExecutorCapabilities(
    provider: ToolsSandboxProvider,
    binding: {
        readonly providerId?: string | null;
        readonly profileId?: string | null;
        readonly profileRevision?: string | null;
        readonly allocationId?: string | null;
        readonly sandboxId?: string | null;
        readonly ownerId?: string | null;
        readonly lifetime?: ToolsSandboxMode | null;
        readonly profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    },
    opts?: {
        readonly toolFamily?: ToolsSandboxToolFamily;
        /** @internal */ probeTimeoutMs?: number;
    },
): Promise<ToolsSandboxExecutorCapabilities> {
    return (await resolveToolsSandboxSessionOpenCapabilities(provider, binding, opts)).capabilities;
}

function normalizeAgentIdentity(value: unknown): string {
    return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function parsePositiveInt(raw: unknown): number | undefined {
    const normalized = typeof raw === "string" ? Number.parseInt(raw, 10) : Number(raw);
    if (!Number.isFinite(normalized) || normalized <= 0) return undefined;
    return Math.floor(normalized);
}

function parseNonNegativeInt(raw: unknown): number | undefined {
    const normalized = typeof raw === "string" ? Number.parseInt(raw, 10) : Number(raw);
    if (!Number.isFinite(normalized) || normalized < 0) return undefined;
    return Math.floor(normalized);
}

/** Locks shorter than this renew at half their timeout; duroxide ignores the buffer. */
const LOCK_BUFFER_MIN_TIMEOUT_MS = 15_000;

function defaultRenewalBuffer(timeoutMs: number | undefined): number | undefined {
    if (timeoutMs === undefined || timeoutMs < LOCK_BUFFER_MIN_TIMEOUT_MS) return undefined;
    return Math.floor(timeoutMs * 0.75);
}

export interface DuroxideLockOptions {
    workerLockTimeoutMs: number;
    workerLockRenewalBufferMs?: number;
    orchestratorLockTimeoutMs: number;
    orchestratorLockRenewalBufferMs?: number;
    sessionLockTimeoutMs?: number;
    sessionLockRenewalBufferMs?: number;
}

/**
 * The duroxide lock settings for this worker. Each value comes from the
 * worker option, then its `PILOTSWARM_*` env var, then the default. An unset
 * renewal buffer defaults to 75% of its lock timeout, so raising a timeout
 * also raises the stall the lock survives; keys left undefined use
 * duroxide's own defaults.
 */
export function resolveDuroxideLockOptions(
    config: Pick<PilotSwarmWorkerOptions, "workerLockTimeoutMs" | "workerLockRenewalBufferMs"
        | "orchestratorLockTimeoutMs" | "orchestratorLockRenewalBufferMs"
        | "sessionLockTimeoutMs" | "sessionLockRenewalBufferMs">,
    env: Record<string, string | undefined> = process.env,
): DuroxideLockOptions {
    const workerLockTimeoutMs = parsePositiveInt(config.workerLockTimeoutMs)
        ?? parsePositiveInt(env.PILOTSWARM_WORKER_LOCK_TIMEOUT_MS)
        ?? 10_000;
    const orchestratorLockTimeoutMs = parsePositiveInt(config.orchestratorLockTimeoutMs)
        ?? parsePositiveInt(env.PILOTSWARM_ORCHESTRATOR_LOCK_TIMEOUT_MS)
        ?? 60_000;
    const sessionLockTimeoutMs = parsePositiveInt(config.sessionLockTimeoutMs)
        ?? parsePositiveInt(env.PILOTSWARM_SESSION_LOCK_TIMEOUT_MS);
    const options: DuroxideLockOptions = {
        workerLockTimeoutMs,
        workerLockRenewalBufferMs: parsePositiveInt(config.workerLockRenewalBufferMs)
            ?? parsePositiveInt(env.PILOTSWARM_WORKER_LOCK_RENEWAL_BUFFER_MS)
            ?? defaultRenewalBuffer(workerLockTimeoutMs),
        orchestratorLockTimeoutMs,
        orchestratorLockRenewalBufferMs: parsePositiveInt(config.orchestratorLockRenewalBufferMs)
            ?? parsePositiveInt(env.PILOTSWARM_ORCHESTRATOR_LOCK_RENEWAL_BUFFER_MS)
            ?? defaultRenewalBuffer(orchestratorLockTimeoutMs),
        sessionLockTimeoutMs,
        sessionLockRenewalBufferMs: parsePositiveInt(config.sessionLockRenewalBufferMs)
            ?? parsePositiveInt(env.PILOTSWARM_SESSION_LOCK_RENEWAL_BUFFER_MS)
            ?? defaultRenewalBuffer(sessionLockTimeoutMs),
    };
    // duroxide reads a missing key as "use the default"; never send undefined.
    for (const key of Object.keys(options) as (keyof DuroxideLockOptions)[]) {
        if (options[key] === undefined) delete options[key];
    }
    return options;
}

/** @internal Workflow script switch: explicit option > deployment env (an opt-out) > on. */
export function resolveWorkflowScriptSettings(
    config: PilotSwarmWorkerOptions["workflowScripts"],
    env: Record<string, string | undefined> = process.env,
): { enabled: boolean } {
    return { enabled: config?.enabled ?? workflowScriptsEnabledFromEnv(env) };
}

/**
 * @internal Step-kind policy, one list for every identity: the explicit option > deployment env
 * (PILOTSWARM_WORKFLOW_STEP_KINDS) > every kind; whether owner-bound trees run Workflows at all follows the user-session
 * settings. A malformed value throws (WORKFLOW_STEP_KINDS_INVALID), so the worker does not start rather than run without it.
 */
export function resolveWorkflowStepKindPolicy(
    config: PilotSwarmWorkerOptions["workflowStepKinds"],
    env: Record<string, string | undefined> = process.env,
): WorkflowStepKindPolicy {
    return config !== undefined ? deploymentStepKindPolicy(config) : workflowStepKindPolicyFromEnv(env);
}

/** @internal Resolve the worker-wide turn cap: explicit option > deployment env > SDK default. */
export function resolveWorkerTurnTimeoutMs(
    explicitValue: unknown,
    envValue: unknown = process.env.PILOTSWARM_TURN_TIMEOUT_MS,
): number {
    if (explicitValue !== undefined) {
        return parseNonNegativeInt(explicitValue) ?? DEFAULT_TURN_TIMEOUT_MS;
    }
    return parseNonNegativeInt(envValue) ?? DEFAULT_TURN_TIMEOUT_MS;
}

/**
 * @internal Resolve the idle-runtime stop delay: explicit option > deployment env > SDK default (0 = never).
 * Only a whole number of milliseconds is accepted; anything else ("30s", "1e3", -1) is ignored with a warning.
 */
export function resolveCopilotClientIdleStopMs(
    explicitValue: unknown,
    envValue: unknown = process.env.PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS,
): number {
    const strict = (raw: unknown): number | undefined => {
        if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
        if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) return Math.min(Number(raw.trim()), Number.MAX_SAFE_INTEGER);
        return undefined;
    };
    const [raw, name] = explicitValue !== undefined
        ? [explicitValue, "copilotClientIdleStopMs"]
        : [envValue, "PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS"];
    if (raw === undefined || raw === null || raw === "") return DEFAULT_COPILOT_CLIENT_IDLE_STOP_MS;
    const ms = strict(raw);
    if (ms !== undefined) return ms;
    console.warn(
        `[PilotSwarmWorker] ignoring ${name}=${JSON.stringify(raw)}: expected a whole number of milliseconds (0 disables); ` +
        `using the default ${DEFAULT_COPILOT_CLIENT_IDLE_STOP_MS} ms.`,
    );
    return DEFAULT_COPILOT_CLIENT_IDLE_STOP_MS;
}

/**
 * @internal Resolve the Copilot runtime's oom_score_adj (issue 441): explicit option > deployment env > none.
 * Only a whole number from -999 to 1000 is accepted; anything else is ignored with a warning and sets none. An
 * option of null is unset and does not fall back to the env var.
 */
export function resolveCopilotRuntimeOomScoreAdj(
    explicitValue: unknown,
    envValue: unknown = process.env.PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ,
): number | undefined {
    const [raw, name] = explicitValue !== undefined
        ? [explicitValue, "copilotRuntimeOomScoreAdj"]
        : [envValue, "PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ"];
    if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return undefined;
    const value = parseOomScoreAdj(raw);
    if (value !== undefined) return value;
    let shown: string;
    try {
        shown = typeof raw === "string" ? JSON.stringify(raw) : String(raw);
    } catch {
        shown = `(${typeof raw})`;
    }
    console.warn(
        `[PilotSwarmWorker] ignoring ${name}=${shown}: expected a whole number from -999 to 1000; ` +
        "the Copilot runtime keeps its inherited oom_score_adj.",
    );
    return undefined;
}

export { buildSystemAgentBootstrapPayload } from "./system-agents.js";

/**
 * PilotSwarmWorker — runs activities and orchestrations.
 *
 * Owns:
 *   - SessionManager (creates/resumes CopilotSessions, holds tools/hooks)
 *   - duroxide Runtime (dispatches activities + orchestrations)
 *   - Session state store (optional, for session dehydration/hydration)
 *
 * In single-process mode, pass this worker to PilotSwarmClient's
 * constructor so they share the database provider and the client can
 * forward tool/hook registrations.
 */
/**
 * Resolve the spawn-tree session IDs for a given session.
 *
 * Walks up to the root ancestor via `parentSessionId`, then returns
 * `[root, ...descendants_of_root]` minus the caller itself. This is the
 * visibility set used by `setLineageSessionLookup` so peer agents
 * (siblings, cousins) under a common root can share session-scoped
 * facts without needing `shared=true`.
 *
 * Exported so tests can verify spawn-tree visibility behavior with a
 * mock `SessionCatalog`.
 *
 * @internal
 */
export async function resolveSpawnTreeSessionIds(
    sessionId: string,
    catalog: Pick<SessionCatalog, "getSession" | "getDescendantSessionIds">,
): Promise<string[]> {
    const seen = new Set([sessionId]);
    const lineage: string[] = [];

    let rootSessionId = sessionId;
    const walked = new Set([sessionId]);
    while (true) {
        const row = await catalog.getSession(rootSessionId);
        const parentSessionId = row?.parentSessionId ?? null;
        if (!parentSessionId || parentSessionId === rootSessionId) break;
        if (walked.has(parentSessionId)) break; // cycle guard
        walked.add(parentSessionId);
        rootSessionId = parentSessionId;
    }

    if (rootSessionId !== sessionId) {
        lineage.push(rootSessionId);
        seen.add(rootSessionId);
    }

    const treeMembers = await catalog.getDescendantSessionIds(rootSessionId);
    for (const memberSessionId of treeMembers) {
        if (seen.has(memberSessionId)) continue;
        lineage.push(memberSessionId);
        seen.add(memberSessionId);
    }

    return lineage;
}

/** Where an installed package directory came from (PilotSwarmWorker._packageDirOwners). */
interface PackageDirProvenance {
    packageId: string;
    revision: string;
    scope: "shared" | "user";
    owner: { provider: string; subject: string } | null;
    /** Set for an exact earlier revision installed for pinned sessions (agent-package-pins.ts): the package it is a revision of. */
    pinnedOf?: string;
}

export class PilotSwarmWorker {
    private config: Omit<PilotSwarmWorkerOptions, "copilotRuntimeOomScoreAdj"> & { waitThreshold: number; copilotRuntimeOomScoreAdj?: number };
    private sessionManager: SessionManager;
    private sessionStore: SessionStateStore | null = null;
    private blobStore: SessionBlobStore | null = null;
    private artifactStore: ArtifactStore | null = null;
    private factStore: FactStore | null = null;
    private graphStore: GraphStore | null = null;
    private runtime: any = null;
    private _evictionTimer: ReturnType<typeof setInterval> | null = null;
    private _provider: any = null;
    private _catalog: SessionCatalog | null = null;
    /** Session turn control: the worker's LISTEN hub (design 4.4). */
    private _turnControlHub: TurnControlHub | null = null;
    private _started = false;
    private _runtimeStartup: Promise<void> | null = null;
    private _stopRequested = false;
    /** Process-level token/key redaction, installed once when identity sessions are on. */
    private _identityRedactionUninstall: (() => void) | null = null;
    private _spawnSdkClient: Promise<{ stop(): Promise<void>; _workflowAgentModelCheck(): any; _workflowDecisionAdmission(): any }> | null = null;
    /** Worker-level tool registry — name → Tool. */
    private toolRegistry = new Map<string, Tool<any>>();
    /** Host-registered ToolsSandbox providers (always includes built-in Null). */
    private readonly _toolsSandboxProviders = new ToolsSandboxProviderRegistry();
    /** Host-registered declarative AdminContributions (startup-only). */
    private readonly _adminContributionRegistry: AdminContributionRegistry;
    /** Registered workspace provider retained for background ToolsSandbox workspace cleanup. */
    private _workspaceProvider: WorkspaceProvider | null = null;
    private _identityUserDelegation: IdentityUserDelegation | null = null;
    /** Loaded skill directories from plugins + direct config. */
    private _loadedSkillDirs: string[] = [];
    /** Loaded skills by name for agent-declared eager prompt injection. */
    private _loadedSkills = new Map<string, Skill>();
    /** Every loaded skill with provenance intact — the name-keyed map above collapses duplicates. */
    private _loadedSkillsAll: Skill[] = [];
    /** Skills `load_skill` may return: everything but user-scope package skills. Refilled in place. */
    private _loadableSkills: Skill[] = [];
    /**
     * A user-scope package's skills, keyed by its owner (`agentOwnerKey`).
     * They are private, so they are NOT in the fleet-wide `_loadableSkills`
     * catalog — but a session OWNED BY that person may load them, exactly as
     * it may already use the private agents from the same package. Held by
     * reference in workerDefaults; cleared and refilled in place on reload.
     */
    private _ownerScopedSkills = new Map<string, Skill[]>();
    /** Raw loaded user-creatable agent configs from plugins + direct config. */
    private _rawLoadedAgents: Array<{ name: string; description?: string; prompt: string; tools?: string[] | null; skills?: string[]; mcpServers?: string[]; inheritDefaultMcpServers?: boolean; namespace?: string; crawler?: boolean; harvester?: boolean; promptLayerKind?: "app-agent" | "app-system-agent" | "pilotswarm-system-agent" }> = [];
    /** Optional PilotSwarm-bundled user agents, loaded only when session policy opts in. */
    private _availableBundledAgents = new Map<string, AgentConfig>();
    /** Loaded agent configs from plugins + direct config, composed for SDK customAgents. */
    private _loadedAgents: Array<{ name: string; description?: string; prompt: string; tools?: string[] | null; skills?: string[]; mcpServers?: Record<string, any>; namespace?: string }> = [];
    /** Loaded MCP server configs from plugins + direct config (the deployment catalog). */
    private _loadedMcpServers: Record<string, any> = {};
    /** Resolved per-agent MCP server maps, keyed by agent name (raw + system agents). */
    private _agentMcpServers: Record<string, Record<string, any>> = {};
    /** Names of catalog servers tagged `"default": true` — the deployment default MCP set. */
    private _defaultMcpServerNames: string[] = [];
    /**
     * Catalog servers restricted with `allowedAgents`: server name → the agent
     * identities allowed to reference it. Filled by `_resolveAgentMcpServers`,
     * which also strips the field from the catalog configs.
     */
    private _mcpAllowedAgents = new Map<string, Set<string>>();
    /** Deployment servers' `identityContexts` (server name → contexts). Held by reference by the SessionManager. */
    private _mcpIdentityContexts = new Map<string, Set<string>>();
    /** Deployment servers' `credentialTarget` (server name → identity token target). Held by reference by the SessionManager. */
    private _mcpCredentialTargets = new Map<string, string>();
    /** The relay that lets a "user" session's MCP server process act as the owner. Null without user-token delegation. */
    private _identityMcpRelay: IdentityMcpRelayHost | null = null;
    /** The relay host, created on first use; null while this worker has no user-token delegation. */
    private _identityMcpRelayWhenReady: () => IdentityMcpRelayHost | null = () => null;
    /**
     * Server names defined by the DEPLOYMENT (plugin dirs + direct config),
     * as opposed to installed packages. A package may not redefine one: the
     * catalog is flat, so it would swap the server every agent talks to.
     * Cleared in place on reload; held by reference in workerDefaults.
     */
    private _deploymentMcpNames = new Set<string>();
    /** MCP declarations gathered from base (default) agents — resolved into the base map. */
    private _baseAgentMcpDecl: { refs: string[]; inherit: boolean } = { refs: [], inherit: false };
    /** Server names from direct worker-config `mcpServers` — legacy every-session semantics. */
    private _directConfigMcpNames: string[] = [];
    /** Resolved base MCP map applied to EVERY session (base-agent opt-ins + direct config). */
    private _baseMcpServers: Record<string, any> = {};
    /** Model provider registry — multi-provider LLM config. */
    private _modelProviders: ModelProviderRegistry | null = null;
    /** Provider-type templates, including types with no static credential. */
    private _modelProviderTypes: ModelProviderRegistry | null = null;
    /** Mtime watcher that re-loads model_providers.json on file change. */
    private _modelProvidersReloader: ReturnType<typeof createModelProvidersReloader> | null = null;
    private _modelProvidersReloadTimer: ReturnType<typeof setInterval> | null = null;
    /** Close admission when drain begins; _started stays true until teardown ends. */
    private _providerReconciliationEnabled = false;
    /** The same check that the Sandbox Manager makes. It starts or repairs the one Cleanup run, unless an admin stopped it. */
    private _ensureToolsSandboxCleanup: (() => Promise<void>) | null = null;
    private _providerReconciliation: Promise<void> | null = null;
    /** Embedded PilotSwarm framework prompt. */
    private _frameworkBasePrompt: string | null = null;
    /** Tool names declared by the embedded PilotSwarm framework default agent. */
    private _frameworkBaseToolNames: string[] = [];
    /** App-level default prompt overlay from app pluginDirs and inline worker config. */
    private _appDefaultPrompt: string | null = null;
    /** Tool names declared by the app-level default agent overlay. */
    private _appDefaultToolNames: string[] = [];
    /** System agents loaded from plugins — started automatically on worker start. */
    private _loadedSystemAgents: AgentConfig[] = [];
    /** Locked SDK management-tier system workflows verified via static descriptors. */
    private _loadedSystemWorkflows = new Map<string, LoadedSystemWorkflow>();
    /** True after the initial constructor plugin load has completed. */
    private _pluginsLoadedOnce = false;
    /** Prevents repeating the disabled-management-agents startup error on package refreshes. */
    private _loggedDisabledMgmtWithProviderError = false;
    private _warnedFailedReleaseAt = Number.NEGATIVE_INFINITY;
    /** Drain/stop abort controller for in-flight ToolsSandbox Cleanup Workflow passes. */
    private _toolsSandboxCleanupPassAbort: AbortController | null = null;
    /** Registered in-process SDK pass handler wired into WorkflowRuntimeDeps.systemWorkflowPassHandlers. */
    private _toolsSandboxCleanupPassHandler: SystemWorkflowPassHandler | null = null;
    /** In-flight `processOnce` promises awaited (bounded) before closing `_catalog` on stop/drain. */
    private _inFlightToolsSandboxCleanupPasses = new Set<Promise<unknown>>();
    private _releaseStoppedToolsSandbox: ((sandboxId: string) => void) | null = null;
    /** Prompt lookup used for direct named/system sessions. */
    private _agentPromptLookup: Record<string, AgentPromptEntry> = {};
    /** Descriptor for the PilotSwarm framework base layer (from system default.agent.md). */
    private _frameworkBaseDescriptor: import("./prompt-layers.js").PromptLayerDescriptor | null = null;
    /** Descriptor for the app default layer (from app default.agent.md or inline config). */
    private _appDefaultDescriptor: import("./prompt-layers.js").PromptLayerDescriptor | null = null;
    /** Session creation policy loaded from session-policy.json. */
    private _sessionPolicy: import("./types.js").SessionPolicy | null = null;
    /**
     * Live allowed-agent-names array. registerActivities captures this exact
     * array once at start(); refreshAgentPackages mutates it IN PLACE so the
     * activity layer never sees a stale copy. Never reassign it.
     */
    private _allowedAgentNamesLive: string[] = [];
    /** Constructor-time pluginDirs snapshot — package dirs are appended per refresh. */
    private _basePluginDirs: string[] = [];
    /**
     * Installed-package dir → owning scope/owner, for agents loaded from
     * agent packages. Empty for plugin dirs the deployment configured itself.
     */
    private _capabilitySources: CapabilitySource[] = [];
    /** SDK skill directories whose skills are loadable but not indexed (the Workflow skills). */
    private _unlistedSkillDirs: string[] = [];
    private _packageDirOwners = new Map<string, PackageDirProvenance>();
    /**
     * The workflow interfaces (agent schemaVersion 5; design 04 "Package-agent
     * I/O export") that the installed active package versions export, by
     * packageAgentKey, as each version's install manifest records them: what
     * ps_list_agents shows for a package agent. Replaced with every refresh.
     */
    private _packageWorkflowInterfaces = new Map<string, unknown>();
    /**
     * Exact earlier package revisions that sessions on this worker are bound
     * to (workflow package pins, R18), by pinned id. Installed with
     * every refresh beside the active versions; their agents serve only the
     * sessions bound to that id (ensurePinnedAgentPackageRevision).
     */
    private _retainedPackageRevisions = new Map<string, AgentPackageInstallEntry & { pinnedOf: string }>();
    private _pinnedCapabilitySources = new Map<string, CapabilitySource>();
    /** Agent-package dynamic install state (docs/proposals/agent-packages.md). */
    private _agentPackagesCacheDir: string | null = null;
    private _agentPackagesRefreshMs = 20_000;
    private _agentPackagesEpoch = -1;
    private _agentPackagesTimer: ReturnType<typeof setInterval> | null = null;
    private _agentPackagesRefreshing = false;
    /** Tools contributed by installed packages, merged under static tools. */
    private _agentPackageTools = new Map<string, Tool<any>>();
    /** Per-package tool maps — lets a session prefer ITS package's handler on a name collision. */
    private _agentPackageToolsByPackage = new Map<string, Map<string, Tool<any>>>();
    /** Package-qualified MCP maps; package names never resolve through the legacy flat catalog. */
    private _agentPackageMcpServersByPackage = new Map<string, Record<string, any>>();
    /** Loaded server name → its canonical id ("<name>" for a deployment server, "pkg:<packageId>/<name>" for a package's). */
    private _mcpCanonicalIds = new Map<string, string>();
    /** Canonical ids whose rows failed validation after a catalog change: offered no methods until they validate again. */
    /** Loaded servers whose definition differs from the published MCP policy (a refresh was rejected): offered nothing. */
    private _mcpUnpublishedServers = new Set<string>();
    /** Last install report — carried in the registry heartbeat's state. */
    private _agentPackagesInstalled: Record<string, { semver: string; sha256: string; status: string; error?: string }> = {};
    /** Worker-registry lifecycle phase (docs/proposals/worker-registry.md). */
    private _workerPhase: "starting" | "ready" | "draining" = "starting";
    /** Write-once registration info; built on the first heartbeat. */
    private _registrarInfo: Record<string, unknown> | null = null;
    /** Event-loop delay histogram for health reporting (reset each beat). */
    private _eventLoopHist: IntervalHistogram | null = null;
    /** Last refresh failure — carried in heartbeat state until a clean pass. */
    private _agentPackagesRefreshError: string | null = null;
    private _featureFlags: FeatureFlagCache | null = null;
    private _registryReporting = false;

    constructor(options: PilotSwarmWorkerOptions) {
        // What a session may use is declared per identity (policy.features). The retired PILOTSWARM_USER_SESSION_* settings
        // and userSessionSettings option stop the worker here, by name, before anything is sealed or served.
        assertNoUserSessionSettings(process.env, options as { userSessionSettings?: unknown });
        // The identity registry is sealed here, before plugins, MCP servers or tools load and before any request is
        // served; a registration after this throws. An invalid registration stops the worker here.
        sealIdentityRegistry();
        // Tool identity declarations and the built-in caller overrides, checked against the sealed registry and the
        // built-ins known here: PilotSwarm's static built-in inventory (tools it defines only at start() or per session
        // included), its declared built-ins and the Copilot CLI built-ins. A bad toolScopeOverrides stops the worker
        // before it serves. Every tool call is checked against the result (tool-identity-check.ts).
        ManagedSession.systemToolDefs();
        ManagedSession.subAgentToolDefs();
        ManagedSession._childManagementToolDefs();
        const knownBindings = [...declaredToolIdentities().keys()];
        const bindingNames = (origin: string) => knownBindings.filter((key) => key.startsWith(`${origin}:`)).map((key) => key.slice(origin.length + 1));
        this._builtinToolInventory = [...new Set([...bindingNames("builtin"), ...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
        // The registered tools bind their rows at start() and at each package refresh (_validateToolIdentities); here
        // nothing is registered yet, so no "tool:" or "package:" row is bound (each names an absent tool, a warning).
        validateToolIdentityDeclarations({ builtins: this._builtinToolInventory, tools: [], toolScopeOverrides: options.toolScopeOverrides });
        this.config = {
            ...options,
            waitThreshold: options.waitThreshold ?? 30,
            turnTimeoutMs: resolveWorkerTurnTimeoutMs(options.turnTimeoutMs),
            copilotClientIdleStopMs: resolveCopilotClientIdleStopMs(options.copilotClientIdleStopMs),
            copilotRuntimeOomScoreAdj: resolveCopilotRuntimeOomScoreAdj(options.copilotRuntimeOomScoreAdj),
        };
        /** @internal Test-only override for registry probe timeout (production default: 10_000 ms). */
        const rawProbeTimeout = (options as { /** @internal */ toolsSandboxProbeTimeoutMs?: number }).toolsSandboxProbeTimeoutMs;
        if (typeof rawProbeTimeout === "number" && Number.isFinite(rawProbeTimeout) && rawProbeTimeout > 0) {
            this._toolsSandboxProviders.setProbeTimeoutMs(rawProbeTimeout);
        }
        const effectiveSessionStateDir = options.sessionStateDir ?? DEFAULT_SESSION_STATE_DIR;

        // Agent packages: resolve the cache dir up front; installation itself
        // runs in start() (needs the CMS catalog) and on every epoch refresh.
        this._basePluginDirs = [...(options.pluginDirs ?? [])];
        if (options.agentPackages) {
            this._eventLoopHist = monitorEventLoopDelay({ resolution: 20 });
            this._eventLoopHist.enable();
            this._agentPackagesCacheDir = options.agentPackages.cacheDir
                ?? path.join(path.dirname(effectiveSessionStateDir), "agent-packages");
            const rawRefresh = options.agentPackages.refreshIntervalMs;
            this._agentPackagesRefreshMs = Number.isFinite(rawRefresh as number) ? Number(rawRefresh) : 20_000;
        }

        // Pick blob backing: explicit options win, but we route through
        // createSessionBlobStore() so the MI flag + account URL path
        // works the same way as for env-driven callers (CLI transport).
        const blobStore = createSessionBlobStore(
            {
                PILOTSWARM_BLOB_USE_MANAGED_IDENTITY: options.blobUseManagedIdentity === undefined
                    ? undefined : String(options.blobUseManagedIdentity),
                PILOTSWARM_USE_MANAGED_IDENTITY: options.useManagedIdentity ? "1" : undefined,
                AZURE_STORAGE_ACCOUNT_URL: options.blobAccountUrl,
                AZURE_STORAGE_CONNECTION_STRING: options.blobConnectionString,
                AZURE_STORAGE_CONTAINER: options.blobContainer,
            },
            { sessionStateDir: effectiveSessionStateDir },
        );

        if (blobStore) {
            this.blobStore = blobStore;
            this.artifactStore = blobStore;
        } else {
            // Local mode: use filesystem-based artifact storage
            const artifactDir = path.join(path.dirname(effectiveSessionStateDir), "artifacts");
            this.artifactStore = new FilesystemArtifactStore(artifactDir);
        }

        let defaultSessionStore: SessionStateStore | null = this.blobStore;
        if (!defaultSessionStore) {
            const storeDir = path.join(path.dirname(effectiveSessionStateDir), "session-store");
            defaultSessionStore = new FilesystemSessionStore(storeDir, effectiveSessionStateDir);
        }
        this.sessionStore = options.sessionStore ?? defaultSessionStore;

        // Register constructor-supplied ToolsSandbox providers before loading
        // plugins so requirement-gated system agents (e.g. sandbox-manager)
        // see them on the first pass.
        const startupProviders = [
            ...(options.hostExtensions?.toolsSandboxProviders ?? []),
            ...(options.toolsSandboxProviders ?? []),
        ];
        for (const sandboxProvider of startupProviders) {
            // Not through the public method: a class of the host can override it, and its fields do not exist yet.
            this._toolsSandboxProviders.register(sandboxProvider);
        }

        // Load plugins and merge with direct config — must happen before SessionManager init
        this._loadPlugins();
        // The per-method MCP rows and the loaded catalog's transport bindings, published together: an unknown deployment
        // server or a STDIO server whose methods declare more than one runAs stops the worker here, before it serves.
        this._publishMcpPolicy("startup");

        // Load model providers: explicit file path > auto-discover > env vars
        // fallback. The reloader mtime-watches the resolved file so a
        // ConfigMap rollout (new/changed models) applies without a pod
        // restart — the registry used to be read exactly once at startup.
        this._modelProvidersReloader = createModelProvidersReloader(options.modelProvidersPath);
        this._modelProviders = this._modelProvidersReloader.current;
        this._modelProviderTypes = this._modelProvidersReloader.types;

        this.sessionManager = new SessionManager(
            options.githubToken,
            this.sessionStore,
            {
                reservedFactPrefixes: options.reservedFactPrefixes,
                frameworkBasePrompt: this._frameworkBasePrompt ?? undefined,
                frameworkBaseToolNames: this._frameworkBaseToolNames,
                appDefaultPrompt: this._appDefaultPrompt ?? undefined,
                appDefaultToolNames: this._appDefaultToolNames,
                systemMessage: this._frameworkBasePrompt ?? undefined,
                agentPromptLookup: this._agentPromptLookup,
                // Workflow package pins (R18): an exact earlier package revision, installed on demand.
                ensurePinnedAgentPackageRevision: (packageId: string) => this.ensurePinnedAgentPackageRevision(packageId),
                frameworkBaseDescriptor: this._frameworkBaseDescriptor ?? undefined,
                appDefaultDescriptor: this._appDefaultDescriptor ?? undefined,
                skillDirectories: this._loadedSkillDirs,
                getBaseV2SkillDirectories: owner => this._getBaseV2SkillDirectories(owner),
                customAgents: this._loadedAgents,
                nativeSubagents: resolveNativeSubagents(options.nativeSubagents),
                // The `load_skill` catalog, BY REFERENCE (cleared and refilled
                // in place on reload): deployment + shared-package skills.
                skills: this._loadableSkills,
                getCapabilitySources: () => this._getCapabilitySources(),
                getWorkflowCapabilitySnapshot: (binding, labels, load, checked) => this.getWorkflowCapabilitySnapshot(binding, labels, load, checked),
                getAgentPackagesEpoch: () => this._agentPackagesEpoch,
                // Private, per-owner skills, also by reference. A session
                // gets the ones its OWNER published, and nobody else's — see
                // SessionManager._skillCatalogForSession (what load_skill
                // will serve) and _ownerSkillsIndexSection (what its prompt
                // says exists).
                ownerScopedSkills: this._ownerScopedSkills,
                mcpServers: this._loadedMcpServers,
                agentMcpServers: this._agentMcpServers,
                baseMcpServers: this._baseMcpServers,
                mcpAllowedAgents: this._mcpAllowedAgents,
                mcpIdentityContexts: this._mcpIdentityContexts,
                mcpCredentialTargets: this._mcpCredentialTargets,
                identityMcpRelay: () => this._identityMcpRelayWhenReady(),
                // An owner-bound executor's HTTP MCP calls through the dispatch gate use the same user fetch as the relay,
                // and only once the relay is ready.
                mcpUserSend: () => this._identityUserDelegation && this._identityMcpRelayWhenReady()
                    ? identityMcpRelaySendFor(this._identityUserDelegation) : null,
                runAsMeAgentEligibility: (agent: { name: string; packageId?: string | null; identityId?: string | null }) => this.runAsMeAgentEligibility(agent),
                deploymentMcpNames: this._deploymentMcpNames,
                mcpCanonicalServerId: (name: string, sources?: readonly CapabilitySource[], packageId?: string | null) => this.mcpCanonicalServerId(name, sources, packageId),
                provider: options.provider,
                modelProviders: this._modelProviders ?? undefined,
                turnTimeoutMs: this.config.turnTimeoutMs,
                turnInactivityTimeoutMs: options.turnInactivityTimeoutMs,
                copilotClientIdleStopMs: this.config.copilotClientIdleStopMs,
                copilotRuntimeOomScoreAdj: this.config.copilotRuntimeOomScoreAdj,
            },
            effectiveSessionStateDir,
        );
        this.sessionManager.setModelProvidersRefresher(() => this._refreshProviderRegistry());
        this.sessionManager.setModelProviderTypes(this._modelProviderTypes);
        this._workspaceProvider = options.workspaceProvider
            ?? (options.workspaceRoots?.length ? createBuiltInWorkspaceProvider(options.workspaceRoots) : null);
        this.sessionManager.setWorkspaceProvider(this._workspaceProvider, this.config.workerNodeId ?? undefined);
        const startupContributions = [
            ...(options.hostExtensions?.adminContributions ?? []),
            ...(options.adminContributions ?? []),
        ];
        this._adminContributionRegistry = new AdminContributionRegistry(startupContributions);
        this.sessionManager.setToolsSandboxExtensions(this._toolsSandboxProviders, this._adminContributionRegistry);
    }

    private _startProviderPolling(): void {
        this._providerReconciliationEnabled = true;
        // Poll for model_providers.json changes (30s, unref'd so it never
        // holds the process open). On reload, swap the worker's registry AND
        // the SessionManager's — new sessions and per-turn model resolution
        // pick up the fresh catalog immediately. The same tick looks after the Cleanup run, also without any model.
        if (!this._modelProvidersReloadTimer && (this._modelProvidersReloader?.path || this._modelProviders || this._ensureToolsSandboxCleanup)) {
            this._modelProvidersReloadTimer = setInterval(() => {
                this._reconcileProvidersAndSystemAgents(true);
            }, 30_000);
            this._modelProvidersReloadTimer.unref?.();
        }
    }

    private _stopProviderPolling(): void {
        this._providerReconciliationEnabled = false;
        if (this._modelProvidersReloadTimer) {
            clearInterval(this._modelProvidersReloadTimer);
            this._modelProvidersReloadTimer = null;
        }
    }

    private _reconcileProvidersAndSystemAgents(refreshProviders: boolean): void {
        // Initial bootstrap and periodic reconciliation share one task. A slow
        // catalog must not accumulate overlapping refreshes or agent starts.
        if (!this._providerReconciliationEnabled || this._providerReconciliation) return;
        this._providerReconciliation = (async () => {
            if (refreshProviders) {
                if (this._modelProvidersReloader?.checkAndReload()) {
                    this._modelProviders = this._modelProvidersReloader.current;
                    this._modelProviderTypes = this._modelProvidersReloader.types;
                    this.sessionManager.setModelProviderTypes(this._modelProviderTypes);
                    console.log(
                        `[PilotSwarmWorker] model providers reloaded from ${this._modelProvidersReloader.path} ` +
                        `(${this._modelProviders?.allModels.length ?? 0} models)`,
                    );
                }
                // Providers are created and deleted at runtime, so the
                // catalog is re-read on the same tick as the file. Without
                // it a provider somebody just added would resolve no
                // credential until the worker restarted.
                await this._refreshProviderRegistry();
            }
            if (this._providerReconciliationEnabled) await this._startSystemAgents();
        })()
            .catch((err) => console.warn(`[PilotSwarmWorker] provider/system reconciliation failed: ${String((err as Error)?.message ?? err)}`))
            // The Cleanup run does not depend on a turn of the Sandbox Manager: a Stop or a missing model can end each of them.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Ensure
            .then(() => (this._providerReconciliationEnabled ? this._ensureToolsSandboxCleanup?.() : undefined))
            .catch((err) => console.warn(`[PilotSwarmWorker] the look at the ToolsSandbox Cleanup run failed: ${String((err as Error)?.message ?? err)}`))
            .finally(() => { this._providerReconciliation = null; });
    }

    /**
     * Rebuild what the SessionManager resolves models against: the TYPES
     * from the file, joined to the PROVIDERS in the database. Falls back to
     * the file alone when there is no catalog, which is what the embedded
     * single-process test worker runs on.
     */
    private async _refreshProviderRegistry(): Promise<void> {
        const store = this._catalog?.providers;
        if (!store || !this._modelProviderTypes) {
            if (this._modelProviders) this.sessionManager.setModelProviders(this._modelProviders);
            return;
        }
        const { buildRuntimeRegistry } = await import("./provider-catalog.js");
        try {
            const [credentials, defaults] = await Promise.all([
                store.allCredentials(),
                store.getDefaults(null),
            ]);
            this._modelProviders = buildRuntimeRegistry(
                this._modelProviderTypes, credentials, defaults.cluster.model);
            // Decision availability is never cached for prompts: Save and Start read it live (CHK 0.8.14 rollout).
            this.sessionManager.setModelProviders(this._modelProviders, { unavailable: false });
        } catch (err) {
            // Provider identity and credentials are authoritative in CMS.
            // Clear the runtime registry so a turn fails closed instead of
            // executing through a stale/file-backed credential (FU-10 keeps
            // this). The manager is told the list is unavailable, so a model
            // that no longer resolves says that, retryably, not "Unknown model".
            this._modelProviders = buildRuntimeRegistry(this._modelProviderTypes, [], null);
            this.sessionManager.setModelProviders(this._modelProviders, { unavailable: true });
            console.warn(`[PilotSwarmWorker] provider registry refresh failed: ${String((err as Error)?.message ?? err)}`);
        }
    }

    /**
     * A Decision provider for one exact shared incarnation and credential version, read fresh from the CMS: null when the
     * row changed, is not shared, or does not serve the model. Workflow Decision nodes and the agent decide tool use it.
     */
    private async _decisionProviderFor(qualifiedModel: string, providerInstanceId: string, providerUpdatedAt: string | null) {
        const providers = this._catalog?.providers;
        if (!providers) return null;
        const credential = await providers.getCredentialByInstanceId(providerInstanceId);
        if (!credential || credential.class !== "shared" || !this._modelProviderTypes
            || credential.instanceId !== providerInstanceId
            || credential.updatedAt !== (providerUpdatedAt ?? undefined)) return null;
        const colon = qualifiedModel.indexOf(":");
        if (colon < 1 || credential.name !== qualifiedModel.slice(0, colon)) return null;
        const { resolveRuntimeDecisionProvider } = await import("./provider-catalog.js");
        const resolved = resolveRuntimeDecisionProvider(this._modelProviderTypes, credential,
            qualifiedModel, providerInstanceId, providerUpdatedAt);
        return resolved ? createDecisionProvider(resolved) : null;
    }

    // ─── Public API ──────────────────────────────────────────

    /**
     * Register tools at the worker level.
     *
     * These tools are available to ALL sessions on this worker.
    * Clients can reference them by name in createSession() via
    * `toolNames: ["tool_name_1", "tool_name_2"]` — the names travel
     * through duroxide as serializable strings, and the worker
     * resolves them to the actual Tool objects at execution time.
     *
     * This is the primary mechanism for custom tools in remote/
     * separate-process mode where client and worker run on
     * different machines.
     */
    registerTools(tools: Tool<any>[]): void {
        for (const tool of tools) {
            this.toolRegistry.set((tool as any).name, tool);
        }
        // A statically registered tool that declares identityCredential "user" acts as the owner in an owner-bound session.
        attachIdentityToolDelegates(tools, this._identityUserDelegation);
        this._pushMergedToolRegistry();
    }

    /**
     * SessionManager resolves tool names against one merged map: statically
     * registered tools win over package tools on a name collision (the
     * static registration is deployment code; a package must not shadow it).
     */
    private _pushMergedToolRegistry(): void {
        const merged = new Map<string, Tool<any>>(this._agentPackageTools);
        for (const [name, tool] of this.toolRegistry) merged.set(name, tool);
        this.sessionManager.setToolRegistry(merged, {
            byPackage: this._agentPackageToolsByPackage,
            staticNames: new Set(this.toolRegistry.keys()),
        });
        this._logToolIdentityInventory(merged);
    }

    private _toolIdentityInventoryLogged = new Set<string>();
    private _builtinToolInventory: string[] = [];

    /**
     * The real inventory the tool identity rows bind to: the registered deployment tools (by name, origin "tool") and
     * each loaded agent package's tools (origin "package", by package id and name), with the built-ins and overrides.
     */
    private _toolIdentityInventory(): ToolIdentityInventory {
        const packageTools: Record<string, Set<string>> = {};
        for (const tools of this._agentPackageToolsByPackage.values()) {
            for (const [name, tool] of tools) {
                const origin = packageToolOrigin(tool);
                if (origin) (packageTools[origin] ??= new Set()).add(name);
            }
        }
        return {
            builtins: this._builtinToolInventory,
            tools: [...this.toolRegistry.values()].filter((tool) => !isBuiltinToolDefinition(tool)).map((tool) => String((tool as any).name)),
            packageTools: Object.fromEntries(Object.entries(packageTools).map(([id, names]) => [id, [...names]])),
            toolScopeOverrides: this.config.toolScopeOverrides,
        };
    }

    /**
     * Bind the tool identity rows to the real registered inventory (ruling on rows that bind later): at start() and at
     * each package refresh, before the new tools are offered. A tool registered after that, or a package tool whose
     * name matches a deployment row, is bound by no row until a validation lists its own (origin, name): it is offered
     * to nobody and refused (TOOL_UNDECLARED). At start a failure stops the worker; on a refresh the last valid binding
     * stays in force.
     */
    private _validateToolIdentities(phase: "start" | "refresh"): void {
        try {
            validateToolIdentityDeclarations(this._toolIdentityInventory());
        } catch (error) {
            if (phase === "start") throw error;
            console.error("[PilotSwarmWorker] tool identity rows not rebound after a package refresh; the last valid binding keeps serving.");
        }
        // A package tool named like a deployment row stays undeclared: logged once.
        for (const [packageId, tools] of this._agentPackageToolsByPackage) {
            for (const name of tools.keys()) {
                const key = `shadow:${packageId}/${name}`;
                if (declaredToolIdentities().has(`tool:${name}`) && !declaredToolIdentities().has(`package:${packageToolOrigin(tools.get(name)) ?? packageId}/${name}`)
                    && !this._toolIdentityInventoryLogged.has(key)) {
                    this._toolIdentityInventoryLogged.add(key);
                    console.warn(`[PilotSwarmWorker] TOOL_UNDECLARED: package ${packageId} tool "${name}" has the name of a deployment tool row; a package tool takes only its own "package:" row, so it is offered to nobody.`);
                }
            }
        }
    }

    /**
     * IDENT-MANIFEST (OSS break, risk R2): a registered deployment or package tool without a row is offered to nobody and
     * refused for every caller, the default identity included. Logged once per name, at registration and at every
     * package refresh; after start, a "tool:" row that names no registered tool is logged too (it grants nothing).
     */
    private _logToolIdentityInventory(merged: Map<string, Tool<any>>): void {
        let report: { undeclared: string[]; unknownRows: string[] };
        try { report = toolIdentityInventoryReport(merged.values()); } catch { return; }
        const fresh = (key: string) => !this._toolIdentityInventoryLogged.has(key) && !!this._toolIdentityInventoryLogged.add(key);
        const undeclared = report.undeclared.filter((name) => fresh(`undeclared:${name}`));
        if (undeclared.length) {
            console.warn(`[PilotSwarmWorker] TOOL_UNDECLARED: these registered tools have no tool identity row and are offered to nobody (declare them with declareToolIdentity): ${undeclared.join(", ")}`);
        }
        if (!this._started) return;
        const unknownRows = report.unknownRows.filter((binding) => fresh(`row:${binding}`));
        if (unknownRows.length) {
            console.warn(`[PilotSwarmWorker] these tool identity rows name no registered tool and grant nothing: ${unknownRows.join(", ")}`);
        }
    }

    /**
     * Session workspaces: set the application's provider. PilotSwarm calls it
     * before every turn of a workspace session. Replaces `workspaceRoots` and
     * any earlier provider; pass null to remove it.
     */
    /** @internal Release local worker workspace state for a detached/deleted sandbox member, skipping stale lifetimes (d3m1). */
    private async _handleToolsSandboxSessionReleased(item: { sessionId?: string | null; lifetimeId?: string | null }): Promise<void> {
        if (!item?.sessionId) return;
        if (item.lifetimeId && this._catalog && typeof this._catalog.getSession === "function") {
            // d4m5: Do not swallow getSession failures — throw so the cleanup item retries rather than
            // releasing a newer lifetime's workspace blindly.
            const current = await this._catalog.getSession(item.sessionId);
            if (current?.lifetimeId && current.lifetimeId !== item.lifetimeId) {
                return;
            }
        }
        await this.sessionManager.releaseWorkspace(item.sessionId, {
            reason: "evict",
            workerNodeId: this.config.workerNodeId ?? os.hostname(),
        }).catch(() => {});
    }

    setWorkspaceProvider(provider: WorkspaceProvider | null): void {
        this._workspaceProvider = provider;
        this.sessionManager.setWorkspaceProvider(provider, this.config.workerNodeId ?? undefined);
    }

    private _hasNonNullToolsSandboxProvider(): boolean {
        return this._toolsSandboxProviders
            ?.listProviders()
            .some((provider) => provider.id !== NULL_TOOLS_SANDBOX_PROVIDER_ID) ?? false;
    }

    private _nonNullToolsSandboxProviderIds(): string[] {
        return this._toolsSandboxProviders
            ?.listProviders()
            .map((provider) => provider.id)
            .filter((id) => id !== NULL_TOOLS_SANDBOX_PROVIDER_ID)
            .sort() ?? [];
    }

    private _meetsAgentRequirement(agent: Pick<AgentConfig, "name" | "requires">): boolean {
        if (!agent.requires) return true;
        if (agent.requires === "tools-sandbox-provider") {
            return this._hasNonNullToolsSandboxProvider();
        }
        console.warn(`[PilotSwarmWorker] Skipping agent "${agent.name}": unsupported requirement "${agent.requires}".`);
        return false;
    }

    private _getToolsSandboxCleanupPassSignal(): AbortSignal {
        this._toolsSandboxCleanupPassAbort ??= new AbortController();
        return this._toolsSandboxCleanupPassAbort.signal;
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla WorkerLeaves
    private _abortToolsSandboxCleanupPasses(reason: string): void {
        const controller = this._toolsSandboxCleanupPassAbort;
        if (controller && !controller.signal.aborted) {
            controller.abort(Object.assign(new Error(reason), { code: "ABORTED" }));
        }
    }

    /**
     * `racePassWithAbort` lets the pass handler return
     * immediately on drain/stop while an underlying `processOnce` call may still
     * be settling its DB or cleanup tail. Wait (bounded) before closing
     * `_catalog` so the pool is never torn down underneath an active pass.
     */
    private async _awaitInFlightToolsSandboxCleanupPasses(timeoutMs: number): Promise<void> {
        const inFlight = this._inFlightToolsSandboxCleanupPasses;
        if (!inFlight || inFlight.size === 0) return;
        const pending = [...inFlight];
        const limitMs = Math.max(0, Math.trunc(timeoutMs));
        if (limitMs === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timedOut = await Promise.race([
                Promise.allSettled(pending).then(() => false),
                new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(true), limitMs);
                    timer.unref?.();
                }),
            ]);
            if (timedOut) {
                console.warn(
                    `[PilotSwarmWorker] ${inFlight.size} in-flight ToolsSandbox cleanup pass(es) `
                    + `did not settle within ${limitMs}ms before catalog close; proceeding with shutdown.`,
                );
            }
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private async _awaitPendingToolsSandboxCancelMarks(timeoutMs: number): Promise<void> {
        if (typeof this.sessionManager?.awaitPendingToolsSandboxCancelMarks !== "function") return;
        const limitMs = Math.max(0, Math.trunc(timeoutMs));
        const { timedOut, pendingCount } = await this.sessionManager.awaitPendingToolsSandboxCancelMarks(limitMs);
        if (timedOut && pendingCount > 0) {
            console.warn(
                `[PilotSwarmWorker] ${pendingCount} pending ToolsSandbox cancel-mark write(s) `
                + `did not settle within ${limitMs}ms before catalog close; proceeding with shutdown.`,
            );
        }
    }

    /** Return a verified SDK management-tier system Workflow loaded by ref, or null if absent/disabled. */
    getSystemWorkflow(ref: string): LoadedSystemWorkflow | null {
        return this._loadedSystemWorkflows?.get(ref) ?? null;
    }

    /** Abort signal wired to in-flight ToolsSandbox Cleanup Workflow passes (aborted on stop/drain). */
    get toolsSandboxCleanupPassSignal(): AbortSignal {
        return this._getToolsSandboxCleanupPassSignal();
    }

    /** @internal Registered SDK pass handler for `pilotswarm/tools-sandbox-cleanup` (null until started). */
    get toolsSandboxCleanupPassHandler(): SystemWorkflowPassHandler | null {
        return this._toolsSandboxCleanupPassHandler ?? null;
    }

    /**
     * Register a host-supplied ToolsSandboxProvider on this worker before start().
     * Provider IDs must be unique and cannot reuse the built-in "null" ID.
     */
    registerToolsSandboxProvider(provider: ToolsSandboxProvider): void {
        if (this._started || this._toolsSandboxProviders.isRegistrationClosed) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Cannot register a ToolsSandboxProvider after the worker has started.",
            });
        }
        const hadNonNull = this._hasNonNullToolsSandboxProvider();
        this._toolsSandboxProviders.register(provider);
        // Reload plugins in place when the first non-null provider is registered
        // after construction (before start()) so requirement-gated agents
        // (sandbox-manager) and startup warnings reflect the provider immediately.
        if (!hadNonNull && this._hasNonNullToolsSandboxProvider() && this._pluginsLoadedOnce) {
            this._resetLoadedPluginState();
            this._loadPlugins();
        }
    }

    /** Read-only view of registered ToolsSandbox providers (always includes the built-in Null provider). */
    get toolsSandboxRegistry(): ToolsSandboxProviderRegistryView {
        return this._toolsSandboxProviders.asReadOnlyView();
    }

    /** Store full config (with tools/hooks) for a session. */
    setSessionConfig(sessionId: string, config: ManagedSessionConfig): void {
        this.sessionManager.setConfig(sessionId, config);
    }

    /** Whether a durable session store is configured. */
    get blobEnabled(): boolean {
        return this.sessionStore !== null;
    }

    /** Whether the worker runtime is running. */
    get isStarted(): boolean {
        return this._started;
    }

    /** @internal — shared with co-located PilotSwarmClient. */
    get provider(): any {
        return this._provider;
    }

    /** Session catalog (CMS) — available when store is PostgreSQL. */
    get catalog(): SessionCatalog | null {
        return this._catalog;
    }

    /** Loaded skill directories. */
    get loadedSkillDirs(): string[] {
        return this._loadedSkillDirs;
    }

    /**
     * Loaded agent configs. Entries may carry `mcpServers` — the agent's
     * RESOLVED server map, which can contain expanded credentials
     * (env-substituted headers). Never serialize these entries wholesale to
     * client-facing surfaces.
     */
    get loadedAgents(): Array<{ name: string; description?: string; prompt: string; tools?: string[] | null; skills?: string[]; mcpServers?: Record<string, any>; namespace?: string }> {
        return this._loadedAgents;
    }

    /** Loaded MCP server configs (the deployment catalog). */
    get loadedMcpServers(): Record<string, any> {
        return this._loadedMcpServers;
    }

    /** Resolved per-agent MCP server maps, keyed by agent name. */
    get agentMcpServers(): Record<string, Record<string, any>> {
        return this._agentMcpServers;
    }

    /** Resolved base MCP map applied to every session (base-agent opt-ins + direct config). */
    get baseMcpServers(): Record<string, any> {
        return this._baseMcpServers;
    }

    /** Names of catalog servers in the deployment default MCP set (`"default": true`). */
    get defaultMcpServerNames(): string[] {
        return this._defaultMcpServerNames;
    }

    /** Server names the deployment defines (plugin dirs + direct config) — names no package may redefine. */
    get deploymentMcpServerNames(): string[] {
        return [...this._deploymentMcpNames];
    }

    /** Catalog servers restricted with `allowedAgents`: server name → allowed agent identities. */
    get restrictedMcpServers(): Record<string, string[]> {
        const out: Record<string, string[]> = {};
        for (const [name, allowed] of this._mcpAllowedAgents) out[name] = [...allowed];
        return out;
    }

    /** Model provider registry (null if no providers configured). */
    get modelProviders(): ModelProviderRegistry | null {
        return this._modelProviders;
    }

    /** System agents loaded from plugins. */
    get systemAgents(): AgentConfig[] {
        return this._loadedSystemAgents;
    }

    /** Session creation policy (null if no session-policy.json found). */
    get sessionPolicy(): import("./types.js").SessionPolicy | null {
        return this._sessionPolicy;
    }

    /** Names of loaded non-system agents that can be created as top-level sessions. */
    get allowedAgentNames(): string[] {
        return this._loadedAgents.map(a => a.name);
    }

    // ─── Lifecycle ───────────────────────────────────────────

    async start(): Promise<void> {
        if (this._started) return;
        this._toolsSandboxProviders.freeze();
        this._stopRequested = false;
        this._toolsSandboxCleanupPassAbort = new AbortController();
        // Hard rule: with identity sessions on, stdout, stderr and Error stacks are scrubbed of tokens and keys.
        // It stays for the life of the process, so shutdown logs are scrubbed too.
        if (!this._identityRedactionUninstall) this._identityRedactionUninstall = maybeInstallIdentityRedaction(process.env);
        // Workflow tools are available again after a stop of this worker (E1-R4).
        this.sessionManager.startWorkflowTools();
        this.sessionManager.startGeneration();
        // d4m3: Sweep any stale managed adoption snapshots left behind by a prior crashed worker process.
        try { sweepManagedAdoptionSnapshots(os.tmpdir(), this.sessionManager.getManagedAdoptionSnapshotTag()); } catch {}

        const trace = this.config.traceWriter ?? (() => {});
        const store = this.config.store;
        const storage = resolveStorageConfig({ options: this.config });
        const runtimeStorageProvider = getRuntimeStorageProvider(storage.runtime.provider);
        const orchestrationConcurrency = parsePositiveInt(process.env.PILOTSWARM_ORCHESTRATION_CONCURRENCY)
            ?? DEFAULT_ORCHESTRATION_CONCURRENCY;
        const workerConcurrency = parsePositiveInt(process.env.PILOTSWARM_WORKER_CONCURRENCY)
            ?? DEFAULT_WORKER_CONCURRENCY;
        const cmsPoolMax = parsePositiveInt(process.env.PILOTSWARM_CMS_PG_POOL_MAX)
            ?? PgSessionCatalog.DEFAULT_POOL_MAX;
        const factsPoolMax = parsePositiveInt(process.env.PILOTSWARM_FACTS_PG_POOL_MAX)
            ?? PgFactStore.DEFAULT_POOL_MAX;

        if ((store.startsWith("postgres://") || store.startsWith("postgresql://")) && !parsePositiveInt(process.env.DUROXIDE_PG_POOL_MAX)) {
            process.env.DUROXIDE_PG_POOL_MAX = String(DEFAULT_DUROXIDE_PG_POOL_MAX);
        }

        this._provider = await this._createProvider(storage);

        // Initialize CMS catalog and facts store.
        // CMS + facts can use a separate URL when running with AAD/MI
        // (passwordless URL whose `user@` segment is the federated UAMI's
        // display name). Defaults to `store` for the legacy
        // connection-string path. The duroxide orchestration store
        // (created above in `_createProvider`) honours the same MI
        // switch via duroxide-node's native Entra path; CMS/facts go
        // through the pg-pool factory using `DefaultAzureCredential`.
        // Retry, then fail the boot. A worker that silently continues without
        // CMS never registers the catalog-gated tools (sweeper maintenance,
        // resource manager) for its entire lifetime — system agents hydrating
        // on such a pod run tool-less and report blocked cycles. Transient PG
        // unavailability during rollouts is exactly when workers boot, so
        // retry briefly; if CMS still isn't reachable, crash and let the
        // orchestrator restart the pod into a healthy state.
        {
            const attempts = 5;
            let lastErr: unknown;
            for (let attempt = 1; attempt <= attempts; attempt += 1) {
                try {
                    this._catalog = await runtimeStorageProvider.createSessionCatalog(storage.runtime);
                    await this._catalog.initialize();
                    if (typeof this._catalog.verifyToolsSandboxBackfill === "function") {
                        const backfill = await this._catalog.verifyToolsSandboxBackfill();
                        if (!backfill.ok) {
                            await this._catalog.close().catch(() => {});
                            this._catalog = null;
                            throw new ToolsSandboxError({
                                code: "SANDBOX_BINDING_MISSING",
                                retryable: false,
                                message: `Refusing to start worker: incomplete ToolsSandbox backfill (${backfill.missingLifetimeIds} missing lifetime_id, ${backfill.missingBindings} missing bindings${backfill.missingMarker ? ", missing 0115_backfill_complete marker" : ""}).`,
                                details: {
                                    missingLifetimeIds: backfill.missingLifetimeIds,
                                    missingBindings: backfill.missingBindings,
                                    ...(backfill.missingMarker ? { missingMarker: true } : {}),
                                },
                            });
                        }
                    }
                    lastErr = null;
                    break;
                } catch (err) {
                    if (err instanceof ToolsSandboxError || String((err as Error)?.message ?? "").includes("INCOMPATIBLE_SCHEMA")) {
                        throw err;
                    }
                    lastErr = err;
                    this._catalog = null;
                    const delayMs = Math.min(15_000, 1_000 * 2 ** (attempt - 1));
                    console.error(`[PilotSwarmWorker] CMS initialization failed (attempt ${attempt}/${attempts}), retrying in ${delayMs}ms:`, err);
                    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
                }
            }
            if (lastErr) {
                throw new Error(`CMS initialization failed after ${attempts} attempts — refusing to run a degraded worker without catalog-gated tools: ${String((lastErr as Error)?.message ?? lastErr)}`);
            }
        }
        // Tell the catalog when the resolved storage (options or env) refuses identity mode (managed
        // identity database auth).
        recordIdentityPlatformRefusal(this._catalog, storage);

        await startToolsSandboxProviders(this._toolsSandboxProviders, this._catalog);

        // Session turn control: one LISTEN connection per worker (design 4.4).
        // Without a PostgreSQL client config the hub still runs on its 5 s look.
        if (this._catalog) {
            // The catalog provider owns how its database is reached (TLS,
            // credentials); the hub only uses PostgreSQL LISTEN.
            const catalog = this._catalog;
            const createClient = catalog.createTurnControlListener
                ? () => catalog.createTurnControlListener!()
                : null;
            this._turnControlHub = new TurnControlHub({
                catalog: this._catalog,
                // resolveStorageConfig always fills it; the type keeps it optional.
                schema: storage.runtime.cmsSchema ?? DEFAULT_CMS_SCHEMA,
                createClient,
                log: (message) => console.warn(message),
            });
            await this._turnControlHub.start();
            this.sessionManager.setTurnControlHub(this._turnControlHub);
        }

        if (this._catalog?.features) {
            this._featureFlags = new FeatureFlagCache(this._catalog.features);
            this.sessionManager.setFeatureFlagCache(this._featureFlags);
            await this._featureFlags.pollRevisionsAndRefresh();
        }

        // ── Provider budgets: the one-time deployment seed ──────────────
        //
        // A fresh cluster holds no providers, and the credentials in the
        // model-providers file are the obvious place to start: each entry
        // that carries a usable key becomes one shared provider named after
        // the entry, so `azure-openai:gpt-5.4` means the same thing before
        // and after this feature and no deployment file has to change.
        //
        // The claim is atomic in the database, so several pods booting
        // together seed exactly once, and it is read ONCE per cluster ever —
        // a provider an administrator later deleted stays deleted rather
        // than reappearing at the next restart.
        //
        // Never fatal. A worker that cannot seed can still run every session
        // whose provider already exists.
        if (this._catalog?.providers && this._modelProviders) {
            try {
                const { bootstrapProviders } = await import("./provider-catalog.js");
                const seeded = await bootstrapProviders(this._catalog.providers, {
                    providers: this._modelProviders.allProviders,
                    defaultModel: this._modelProviders.defaultModel,
                });
                if (seeded.claimed) {
                    console.log(`[PilotSwarmWorker] seeded ${seeded.created} provider(s) from the model-providers file`);
                }
            } catch (err) {
                console.warn(`[PilotSwarmWorker] provider seed skipped: ${String((err as Error)?.message ?? err)}`);
            }
            await this._refreshProviderRegistry();
        }

        // ── Facts store: base PgFactStore (default) or an EnhancedFactStore
        //    provider (enhancedfactstore 07 P3). Shared resolver keeps the
        //    worker/client/management in lockstep.
        this.factStore = await runtimeStorageProvider.createFactStore(storage.runtime);
        await this.factStore.initialize();
        const enhancedFactStore = runtimeStorageProvider.getEnhancedFactStore?.(this.factStore)
            ?? (isEnhancedFactStore(this.factStore) ? this.factStore : undefined);

        // ── Durable embedder lifecycle (enhancedfactstore 07 P5) ────────────
        //   When horizonEmbed is configured AND the store is an enhanced store
        //   that was provisioned for embedding, ensure the single eternal in-DB
        //   embed loop is running. The provider already configures + starts it
        //   idempotently inside initialize() (advisory-locked → one loop per
        //   schema across all workers); here the worker OBSERVES that state and
        //   ENSURES recovery if the loop is somehow not running, logging the
        //   outcome for operators. This is lifecycle control only — the loop
        //   itself runs inside HorizonDB (pg_durable), never inline in
        //   orchestration (determinism boundary).
        //
        //   It is INTENTIONAL that worker shutdown does NOT stop the loop (see
        //   stop()): the loop is a SHARED durable resource. Stopping it on one
        //   worker's shutdown would halt embedding for the whole fleet, and a
        //   rolling restart would leave it stopped. It is started idempotently
        //   and only ever stopped by an explicit operator action.
        if (storage.runtime.embedding && enhancedFactStore?.capabilities.embedder) {
            try {
            let st = await enhancedFactStore.embedderStatus();
                if (!st.running) {
                    // Recovery: the provider's boot start did not take (or a
                    // prior loop was stopped). startEmbedder is idempotent +
                    // advisory-locked, so this converges on exactly one loop.
                    st = await enhancedFactStore.startEmbedder();
                }
                trace(`[worker] durable embedder: running=${st.running}${st.instanceId ? `, instance=${st.instanceId}` : ""}`);
            } catch (err) {
                // Non-fatal: without the embedder, semantic/hybrid search simply
                // degrades to lexical (provider hybrid-degrade). Do not take the
                // worker down over an embedder hiccup.
                console.error("[PilotSwarmWorker] durable embedder start/verify failed (semantic search degraded to lexical):", err);
            }
        }

        // ── Graph store: SEPARATE, opt-in provider (07 D2). Present iff
        //    graphDatabaseUrl is configured. Never selected implicitly.
        if (storage.runtime.graph?.enabled) {
            let candidate: GraphStore | undefined;
            try {
                candidate = await runtimeStorageProvider.createGraphStore?.(storage.runtime);
                if (candidate) await candidate.initialize();
                this.graphStore = candidate ?? null;
            } catch (err) {
                // A failed graph init disables graph tools without taking down
                // facts — graph is optional and isolated. Close the half-open
                // pool the provider opened before initialize() threw.
                await candidate?.close().catch(() => {});
                this.graphStore = null;
                console.error("[PilotSwarmWorker] graph store initialization failed (graph tools disabled):", err);
            }
        }

        trace(
            `[worker] runtime storage provider=${storage.runtime.provider}, enhancedFacts=${enhancedFactStore ? "on" : "off"}, graph=${this.graphStore ? "on" : "off"}; ` +
            `postgres pools: duroxidePgPoolMax=${process.env.DUROXIDE_PG_POOL_MAX ?? "(unset)"}, ` +
            `cmsPoolMax=${cmsPoolMax}, factsPoolMax=${factsPoolMax}; ` +
            `turnTimeoutMs=${this.config.turnTimeoutMs}, copilotClientIdleStopMs=${this.config.copilotClientIdleStopMs}, ` +
            `copilotRuntimeOomScoreAdj=${this.config.copilotRuntimeOomScoreAdj ?? "(unset)"}`,
        );
        if (this.config.copilotRuntimeOomScoreAdj !== undefined) {
            const configured = this.config.copilotRuntimeOomScoreAdj;
            const own = readOwnOomScoreAdj();
            console.log(
                `[PilotSwarmWorker] Copilot runtime oom_score_adj configured: ${configured}` +
                (process.platform !== "linux" ? ` (ignored: ${process.platform} is not Linux)`
                    : own === undefined ? " (this worker's own score is unreadable)" : ` (this worker's own: ${own})`),
            );
            const warning = oomScorePreferenceWarning(configured, own);
            if (warning) console.warn(warning);
        }
        this.sessionManager.setFactStore(this.factStore);
        this.sessionManager.setGraphStore(this.graphStore);

        // ── Agent packages: initial install AFTER the stores settle (the
        //    first heartbeat writes the worker's write-once capability info,
        //    which reads factStore/graphStore) but BEFORE the runtime exists
        //    so the first session on a fresh pod already sees registry
        //    agents. A registry problem degrades to zero packages, never a
        //    failed boot.
        if (this._agentPackagesCacheDir) {
            await this.refreshAgentPackages({ force: true });
        }
        // Registered + converged (or intentionally package-less): the next
        // heartbeat advertises ready. Draining is set in gracefulShutdown.
        this._workerPhase = "ready";
        if (this._catalog) {
            this.sessionManager.setSessionCatalog(this._catalog);
            this.sessionManager.setLineageSessionLookup(async (sessionId) => (
                resolveSpawnTreeSessionIds(sessionId, this._catalog!)
            ));
            // Wire the ToolsSandbox runtime automatically at trusted startup when
            // at least one managed ToolsSandboxProvider is registered on this worker.
            const hasManagedSandboxProvider = this._toolsSandboxProviders.listProviders()
                .some((p) => p.id !== NULL_TOOLS_SANDBOX_PROVIDER_ID);
            const cmsCatalog = this._catalog as PgSessionCatalog;
            if (hasManagedSandboxProvider
                && typeof cmsCatalog.requireSessionSandboxBinding === "function"
                && typeof cmsCatalog.recordManagedToolCall === "function"
                && typeof cmsCatalog.asCheckoutWriterLeaseStore === "function") {
                // Include per-process PID + boot nonce so a restarted worker on the same
                // workerNodeId ALWAYS advances the lease epoch and fences any hung predecessor.
                const workerOwnerId = `${this.config.workerNodeId ?? `worker-${os.hostname()}`}:${process.pid}:${randomUUID().slice(0, 8)}`;
                this.sessionManager.setToolsSandboxRuntime({
                    providers: this._toolsSandboxProviders.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(cmsCatalog),
                    journal: createCmsManagedToolCallJournalStore(cmsCatalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(cmsCatalog),
                    ownerId: workerOwnerId,
                    releaseStoppedSandbox: (sandboxId) => this._releaseStoppedToolsSandbox?.(sandboxId),
                    describeWorkspace: async (sessionId, binding, sessionWorkspace, sessionDefaults) => {
                        const wp = this.sessionManager.getWorkspaceProvider();
                        const row = await this._catalog?.getSession(sessionId);
                        const owner = normalizeWorkspaceSandboxOwner(row?.owner);
                        const rootSessionId = row?.rootSessionId ?? sessionId;
                        const target = binding.kind === "shared" && binding.workspaceRef
                            ? { lifetime: "shared" as const, sandboxId: binding.sandboxId!, workspaceRef: binding.workspaceRef }
                            : {
                                lifetime: "dedicated" as const,
                                sandboxId: binding.sandboxId!,
                                sessionId,
                                rootSessionId,
                                workspace: sessionWorkspace ?? null,
                                defaults: sessionDefaults ?? null,
                            };
                        const hasFolders = target.lifetime === "shared" || hasSandboxFolders(target.workspace, target.defaults);
                        // Without folders a session starts in an empty folder of its sandbox. A Windows session always has its own folder.
                        const needsFolders = binding.profileSnapshot?.sandboxOs === "windows" && owner && wp?.describeForSandbox;
                        if (!hasFolders && !needsFolders) return null;
                        const refused = refuseUnusableSandboxFolders({ provider: wp, owner });
                        if (refused) throw new ToolsSandboxError({ code: refused.code, retryable: false, message: refused.message });
                        let described: Awaited<ReturnType<typeof describeWorkspaceForSandbox>>;
                        /** @internal Test-only override for Dedicated turn-start describe timeout (production default: 30_000 ms). */
                        const rawDescTimeout = (this.config as { /** @internal */ toolsSandboxDescribeTimeoutMs?: number }).toolsSandboxDescribeTimeoutMs;
                        const describeTimeoutMs = typeof rawDescTimeout === "number" && Number.isFinite(rawDescTimeout) && rawDescTimeout > 0
                            ? Math.max(20, Math.round(rawDescTimeout))
                            : DEFAULT_DESCRIBE_WORKSPACE_TIMEOUT_MS;
                        try {
                            described = await raceWithTimeoutAndSignal(
                                (timedSignal) => describeWorkspaceForSandbox(wp, {
                                    owner: owner!,
                                    target,
                                    providerId: binding.providerId ?? "",
                                    profileId: binding.profileId ?? "",
                                    profileRevision: binding.profileRevision ?? "",
                                    signal: timedSignal,
                                }),
                                {
                                    timeoutMs: describeTimeoutMs,
                                    makeTimeoutError: () => new ToolsSandboxError({
                                        code: "WORKSPACE_UNAVAILABLE",
                                        retryable: true,
                                        message: `Managed sandbox workspace describe failed: timed out after ${describeTimeoutMs} ms.`,
                                    }),
                                },
                            );
                        } catch (descErr: any) {
                            if ((descErr instanceof ToolsSandboxError) && descErr.code.startsWith("WORKSPACE_")) {
                                throw descErr;
                            }
                            throw new ToolsSandboxError({
                                code: "WORKSPACE_UNAVAILABLE",
                                retryable: !(descErr instanceof ToolsSandboxError) || descErr.retryable,
                                message: `Managed sandbox workspace describe failed: ${descErr?.message ?? String(descErr)}`,
                            });
                        }
                        if (!described.ok) {
                            const wsErr = new ToolsSandboxError({
                                code: described.code,
                                retryable: described.code === "WORKSPACE_UNAVAILABLE" && described.retryable !== false,
                                message: described.message,
                            });
                            if (typeof described.retryAfterMs === "number") {
                                (wsErr as any).retryAfterMs = described.retryAfterMs;
                            }
                            throw wsErr;
                        }
                        // The caller opens the session again without folders, as on the Worker (section 4.11).
                        if (described.missingHome) {
                            throw new ToolsSandboxError({
                                code: "WORKSPACE_UNAVAILABLE", retryable: true, message: described.missingHome.message, details: { missingHome: described.missingHome.code },
                            });
                        }
                        if (!described.workspace || described.workspace.folders.length === 0 || !described.workspace.workingDirectory) {
                            throw new ToolsSandboxError({
                                code: "WORKSPACE_UNAVAILABLE",
                                retryable: false,
                                message: "Managed sandbox requires a resolved workspace with a working directory; refusing to start sandbox without a workspace.",
                            });
                        }
                        return described.workspace;
                    },
                    resolveSessionOpenCapabilities: async (_sessionId, binding, openOpts) => {
                        const provider = binding.providerId
                            ? this._toolsSandboxProviders.get(binding.providerId)
                            : undefined;
                        if (!provider) {
                            return {
                                capabilities: { tools: [], mcpServers: [], supportsScripts: false },
                                listedProfiles: null,
                                profileRevision: binding.profileRevision ?? null,
                                profileSnapshot: binding.profileSnapshot ?? null,
                            };
                        }
                        /** @internal Test-only override for probe timeout (production default: 10_000 ms). */
                        const rawProbeTimeout = (this.config as { /** @internal */ toolsSandboxProbeTimeoutMs?: number }).toolsSandboxProbeTimeoutMs;
                        return await resolveToolsSandboxSessionOpenCapabilities(
                            provider,
                            binding,
                            {
                                ...(openOpts?.toolFamily ? { toolFamily: openOpts.toolFamily } : {}),
                                ...(typeof rawProbeTimeout === "number" ? { probeTimeoutMs: rawProbeTimeout } : {}),
                            },
                        );
                    },
                });
            }
            // The agent decide tool's host: the same provider store and provider factory as Workflow Decision nodes.
            const providers = this._catalog.providers;
            if (providers) {
                this.sessionManager.setDecideToolHost({
                    providerStore: providers,
                    providerTypes: () => this._modelProviderTypes,
                    providerFor: (qualifiedModel, providerInstanceId, providerUpdatedAt) =>
                        this._decisionProviderFor(qualifiedModel, providerInstanceId, providerUpdatedAt),
                });
            }
        }

        // Inspect tools (e.g. agent-tuner read tools) need a duroxide client
        // for orchestration stats and execution-history reads. Use a dedicated
        // client; tuner tools are read-only.
        const inspectClient = new Client(this._provider);
        this.sessionManager.setDuroxideClient(inspectClient);

        // The full Workflow engine (owner decision 2026-11-08T15:30Z): every worker serves orchestration 1.0.83's intake and
        // request turns, the Workflow controller and the agent host of agent states (milestone-worker.ts).
        const milestone = await import("./workflow/milestone-worker.js");

        const runtimeOptions = {
            workerTagFilter: { defaultAnd: [AGENT_HANDOFF_CAPABILITY, WORKSPACE_CAPABILITY, TURN_CONTROL_CAPABILITY, SIGNALS_CAPABILITY, ...milestone.WORKFLOW_MILESTONE_WORKER_TAGS] },
            orchestrationConcurrency,
            workerConcurrency,
            dispatcherPollIntervalMs: 10,
            ...resolveDuroxideLockOptions(this.config),
            logLevel: this.config.logLevel ?? "error",
            maxSessionsPerRuntime: this.config.maxSessionsPerRuntime ?? 50,
            sessionIdleTimeoutMs: this.config.sessionIdleTimeoutMs ?? 3_600_000,
            workerNodeId: this.config.workerNodeId,
        };

        this.runtime = new Runtime(this._provider, runtimeOptions);
        trace(
            `[worker] runtime options: orchestrationConcurrency=${runtimeOptions.orchestrationConcurrency}, ` +
            `workerConcurrency=${runtimeOptions.workerConcurrency}, ` +
            `dispatcherPollIntervalMs=${runtimeOptions.dispatcherPollIntervalMs}, ` +
            `workerLockTimeoutMs=${runtimeOptions.workerLockTimeoutMs}, ` +
            `workerLockRenewalBufferMs=${runtimeOptions.workerLockRenewalBufferMs ?? "(duroxide default)"}, ` +
            `orchestratorLockTimeoutMs=${runtimeOptions.orchestratorLockTimeoutMs}, ` +
            `orchestratorLockRenewalBufferMs=${runtimeOptions.orchestratorLockRenewalBufferMs ?? "(duroxide default)"}, ` +
            `sessionLockTimeoutMs=${runtimeOptions.sessionLockTimeoutMs ?? "(duroxide default)"}, ` +
            `sessionLockRenewalBufferMs=${runtimeOptions.sessionLockRenewalBufferMs ?? "(duroxide default)"}, ` +
            `maxSessionsPerRuntime=${runtimeOptions.maxSessionsPerRuntime}, ` +
            `sessionIdleTimeoutMs=${runtimeOptions.sessionIdleTimeoutMs}, ` +
            `workerNodeId=${runtimeOptions.workerNodeId ?? "(unset)"}`,
        );
        if (!runtimeOptions.workerNodeId) {
            // Without a stable process-level session identity, duroxide
            // serializes same-session activities, so the stop-turn fast path
            // (same-affinity abortTurn) cannot run concurrently with an
            // in-flight runTurn. Stop still works via dropped-future
            // cancellation, just slower (~lock-renewal interval + poll).
            console.warn(
                "[PilotSwarmWorker] workerNodeId is not set: stop-turn will rely on the slow " +
                "cancellation backstop (~2-7s) instead of the fast same-affinity interrupt. " +
                "Set workerNodeId (e.g. POD_NAME or hostname) for mid-flight stop responsiveness.",
            );
        }

        // The store the activities' own clients use; a workflow agent state's child is created through one (milestone).
        const nonNullSandboxProviders = this._toolsSandboxProviders
            .listProviders()
            .filter((p) => p.id !== "null");
        const internalClientConfig: NonNullable<Parameters<typeof registerActivities>[8]> = {
            storageConfig: storage,
            duroxideSchema: storage.duroxide.schema,
            factsSchema: storage.runtime.factsSchema,
            cmsFactsDatabaseUrl: storage.runtime.sessionCatalogUrl ?? storage.runtime.url,
            enhancedFactsDatabaseUrl: storage.runtime.factStoreUrl,
            factsProvider: storage.runtime.provider === "horizondb" ? "horizon" : "pg",
            enhancedFactsSchema: storage.runtime.provider === "horizondb" ? storage.runtime.factsSchema : undefined,
            useManagedIdentity: storage.runtime.useManagedIdentity,
            aadDbUser: storage.runtime.aadDbUser,
            ...(this.config.modelProvidersPath ? { modelProvidersPath: this.config.modelProvidersPath } : {}),
            ...(nonNullSandboxProviders.length > 0 ? { toolsSandboxProviders: nonNullSandboxProviders } : {}),
            ...(typeof (this.config as { toolsSandboxDescribeTimeoutMs?: number }).toolsSandboxDescribeTimeoutMs === "number"
                ? { toolsSandboxDescribeTimeoutMs: (this.config as { toolsSandboxDescribeTimeoutMs?: number }).toolsSandboxDescribeTimeoutMs }
                : {}),
        };
        registerActivities(
            this.runtime,
            this.sessionManager,
            this.sessionStore,
            this.config.githubToken,
            this._catalog,
            this._provider,
            storage.duroxide.url,
            storage.runtime.cmsSchema,
            internalClientConfig,
            this._loadedSystemAgents,
            this._sessionPolicy,
            this._allowedAgentNamesLive,
            this._rawLoadedAgents,
            this.factStore,
            this.config.workerNodeId,
            this.artifactStore,
            this.config.testOptions?.intakeAdmissionRetryDelaysMs ? { intakeAdmissionRetryDelaysMs: this.config.testOptions.intakeAdmissionRetryDelaysMs } : undefined,
        );

        // Fast-fail sentinels for retired orchestration versions (1.0.26..1.0.81).
        // Registered BEFORE active versions so Duroxide receives versions in
        // strictly increasing semver order, and kept out of
        // DURABLE_SESSION_ORCHESTRATION_REGISTRY so worker capabilities
        // advertise only active supported versions.
        //
        // I1: Duroxide's finalize_turn can overwrite a step-0 generator throw
        // with a Nondeterminism cancellation mismatch when the retired history
        // holds cancelled race futures. Persist the actionable error durably to
        // CMS (state="error", lastError, session.error event) via a best-effort
        // observer whenever a sentinel fires so the operator/user always sees
        // ORCHESTRATION_VERSION_RETIRED + the archive branch/guide pointer.
        const onRetiredSentinelTriggered = ({ version, sessionId, error }: {
            version: string;
            sessionId?: string;
            error: ReturnType<typeof import("./orchestration-version.js").retiredSessionOrchestrationError>;
        }) => {
            if (!sessionId || !this._catalog) return;
            const catalog = this._catalog;
            const nodeId = this.config.workerNodeId;
            void (async () => {
                // N4: skip CMS writes when the session was already soft-deleted
                // (for example, deleteSession soft-deletes before cancelling).
                try {
                    const existing = await catalog.getSession(sessionId);
                    if (!existing || existing.deletedAt) return;
                } catch {
                    return;
                }
                try {
                    await catalog.updateSession(sessionId, {
                        state: "error",
                        lastError: error.message,
                        waitReason: null,
                        lastActiveAt: new Date(),
                        // Its turn never goes on.
                        closeControls: true,
                    });
                } catch {}
                try {
                    await catalog.recordEvents(sessionId, [{
                        eventType: "session.error",
                        data: {
                            code: error.code,
                            version,
                            message: error.message,
                            retiredRange: error.retiredRange,
                            supportedRange: error.supportedRange,
                            archiveBranch: error.archiveBranch,
                            archiveUrl: error.archiveUrl,
                            buildGuide: error.buildGuide,
                        },
                    }], nodeId);
                } catch {}
            })();
        };
        for (const sentinel of DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS) {
            this.runtime.registerOrchestrationVersioned(
                DURABLE_SESSION_ORCHESTRATION_NAME,
                sentinel.version,
                createRetiredOrchestrationSentinel(sentinel.version, onRetiredSentinelTriggered),
            );
        }
        for (const registration of DURABLE_SESSION_ORCHESTRATION_REGISTRY) {
            this.runtime.registerOrchestrationVersioned(
                DURABLE_SESSION_ORCHESTRATION_NAME,
                registration.version,
                registration.handler,
            );
        }
        // Orchestration 1.0.83's intake activities (claim and settle).
        milestone.registerWorkflowMilestoneSessions(this.runtime, { store: this._catalog?.workflowStore?.() ?? null });

        // Workflows: the controller and its orchestrations, registered on every worker with a workflow store, so a workflow
        // whose script nodes this worker does not run is refused with a clear message instead of waiting.
        const workflowScriptSettings = resolveWorkflowScriptSettings(this.config.workflowScripts);
        this.sessionManager.workflowScriptsEnabled = workflowScriptSettings.enabled;
        const workflowStepKinds = resolveWorkflowStepKindPolicy(this.config.workflowStepKinds);
        this.sessionManager.workflowStepKinds = workflowStepKinds;
        const workflowClient = new Client(this._provider);
        const resolveWorkflowToolBinding = async (sessionId: string) => {
            if (!this._catalog?.getSessionCreationConfig) throw new Error("Workflow tool-policy storage is unavailable.");
            const config = await this._catalog.getSessionCreationConfig(sessionId);
            const { readWorkflowToolBinding } = await import("./workflow/tool-policy.js");
            return readWorkflowToolBinding(config?.workflowReadmissionBinding ?? config?.workflowToolBinding);
        };
        const authorizeWorkflowParentNotification = async (sessionId: string, parentSessionId: string) => {
            if (!this._catalog) throw new Error("Workflow parent catalog is unavailable.");
            const [child, parent] = await Promise.all([
                this._catalog.getSession(sessionId), this._catalog.getSession(parentSessionId),
            ]);
            if (!child || child.parentSessionId !== parentSessionId || !parent || parent.deletedAt
                || ["completed", "failed", "cancelled"].includes(parent.state ?? "")) return false;
            // Stage 2.2: an agent's test never wakes the session: its test bench notifies nobody (test-bench.ts).
            if (isWorkflowTestBench(child)) return false;
            const { resolveEffectiveSpawnOwner } = await import("./cms.js");
            const [childOwner, parentOwner] = await Promise.all([
                resolveEffectiveSpawnOwner(id => this._catalog!.getSession(id), sessionId),
                resolveEffectiveSpawnOwner(id => this._catalog!.getSession(id), parentSessionId),
            ]);
            return Boolean(childOwner && parentOwner && childOwner.provider === parentOwner.provider
                && childOwner.subject === parentOwner.subject);
        };
        // A parent whose session orchestration has ended reads no queued message: none is queued, and the caller is told
        // (adversarial review WFO-3: the catalog row alone said the parent was there).
        const notifyWorkflowParent = workflowParentNotifier(workflowClient);
        // Shared Workflow host factory (used by Workflow spawn steps and Sandbox Manager cleanup tools).
        const createWorkflowHost = async (client: any) => {
            const [{ PilotSwarmClient }, { createWorkflowAgentResolver }, { createPackageWorkflowSource }, { readWorkflowPackagePins }, { workflowTestModeFromEnv }] = await Promise.all([
                import("./client.js"),
                import("./workflow/agent-resolver.js"),
                import("./workflow/session-packages.js"),
                import("./workflow/package-pins.js"),
                import("./workflow/test-mode-switch.js"),
            ]);
            if (!this._provider || !this._catalog || !this.factStore) {
                throw new Error("Workflow spawn host requires the worker's shared provider, catalog, and fact store.");
            }
            this._spawnSdkClient ??= (async () => {
                const sdkClient = new PilotSwarmClient({ store: storage.duroxide.url, cmsSchema: storage.runtime.cmsSchema, ...internalClientConfig });
                await sdkClient._startOnShared({ provider: this._provider!, catalog: this._catalog!, factStore: this.factStore! });
                return sdkClient;
            })();
            const sdkClient = await this._spawnSdkClient;
            const packageWorkflows = this.artifactStore
                ? createPackageWorkflowSource({ catalog: this._catalog, artifactStore: this.artifactStore }) : undefined;
            return {
                store: this._catalog.workflowStore!(),
                catalog: this._catalog,
                duroxideClient: client,
                readPackagePins: (id: string) => readWorkflowPackagePins(this._catalog!, id),
                scripts: workflowScriptSettings.enabled,
                stepKinds: workflowStepKinds,
                sandboxScripts: createWorkflowSandboxScripts({ catalog: this._catalog, provider: (id) => this._toolsSandboxProviders.get(id) }),
                ...(packageWorkflows ? { packageWorkflows } : {}),
                checkAgentModel: sdkClient._workflowAgentModelCheck(),
                ...sdkClient._workflowDecisionAdmission(),
                describeAgentTools: (node: any, binding: any, caller: any, agent: any) => this.sessionManager.describeWorkflowAgentTools(node, binding, caller, agent),
                testMode: workflowTestModeFromEnv(),
                resolveAgent: createWorkflowAgentResolver({
                    catalog: this._catalog,
                    deploymentAgents: () => ({ userAgents: [...this._rawLoadedAgents], systemAgents: [...this._loadedSystemAgents] }),
                }),
            };
        };

        // Workflow: drafts, publication and durable runs (migration 0088).
        if (this._catalog?.workflowStore) {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla WorkerStart
            const cleanupPassProcessor =
                this._hasNonNullToolsSandboxProvider()
                && typeof this._catalog.claimToolsSandboxCleanupBatch === "function"
                    ? new ToolsSandboxCleanupProcessor({
                        catalog: this._catalog as unknown as ToolsSandboxCleanupStore,
                        getProvider: (id) => this._toolsSandboxProviders.get(id),
                        listLocalProviderIds: () => this._nonNullToolsSandboxProviderIds(),
                        getWorkspaceProvider: () => this._workspaceProvider,
                        workerId: this.config.workerNodeId ? `worker:${this.config.workerNodeId}` : undefined,
                        endOfProgram: askForEndOfProgram(workflowClient),
                        onSessionReleased: (item) => this._handleToolsSandboxSessionReleased(item),
                        onError: (err) => {
                            const sanitized = sanitizeToolsSandboxCleanupError(err);
                            console.warn(`[ToolsSandboxCleanup] Pass sub-step error (${sanitized.code}): ${sanitized.text}`);
                        },
                        // At most once a minute, as for the late releases. No name of a session or sandbox.
                        onPoisonItem: (item, error) => {
                            if (performance.now() - this._warnedFailedReleaseAt < 60_000) return;
                            this._warnedFailedReleaseAt = performance.now();
                            console.warn(`[ToolsSandboxCleanup] A ${item.scope} release failed ${item.attempts} times, and is tried again. Last error: ${sanitizeToolsSandboxCleanupError(error).text}`);
                        },
                    })
                    : null;
            const runTrackedProcessOnce = cleanupPassProcessor
                ? (opts: { ownerToken: string; signal: AbortSignal; limit: number; sandboxId?: string }) => {
                    const run = cleanupPassProcessor.processOnce(opts);
                    const settled = run.then(() => undefined, () => undefined);
                    const inFlight = (this._inFlightToolsSandboxCleanupPasses ??= new Set());
                    inFlight.add(settled);
                    void settled.finally(() => {
                        inFlight.delete(settled);
                    });
                    return run;
                }
                : undefined;
            // The person waits for this stop: do not wait for the next pass, which does it if this one fails.
            this._releaseStoppedToolsSandbox = runTrackedProcessOnce ? (sandboxId) => {
                const signal = this._getToolsSandboxCleanupPassSignal();
                if (signal.aborted) return;
                runTrackedProcessOnce({ ownerToken: `folders:${randomUUID()}`, signal, limit: 1, sandboxId }).catch((err) => {
                    console.warn(`[ToolsSandboxCleanup] The release of a stopped sandbox is left to the next pass: ${sanitizeToolsSandboxCleanupError(err).text}`);
                });
            } : null;
            const baseCleanupPassHandler = createToolsSandboxCleanupPassHandler({
                catalog: this._catalog,
                workflowStore: this._catalog.workflowStore(),
                ...(runTrackedProcessOnce ? { runProcessOnce: runTrackedProcessOnce } : {}),
                hasProvider: () => this._hasNonNullToolsSandboxProvider(),
                workerNodeId: this.config.workerNodeId ?? os.hostname(),
                descriptor: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
            });
            const cleanupPassHandler: SystemWorkflowPassHandler = (context) => {
                const combinedSignal = AbortSignal.any([
                    context.signal,
                    this._getToolsSandboxCleanupPassSignal(),
                ]);
                return baseCleanupPassHandler({
                    ...context,
                    signal: combinedSignal,
                });
            };
            this._toolsSandboxCleanupPassHandler = cleanupPassHandler;

            registerWorkflow(this.runtime, {
                store: this._catalog.workflowStore(),
                catalog: this._catalog,
                enabled: () => workflowScriptSettings.enabled,
                stepKinds: () => workflowStepKinds,
                resolveToolBinding: resolveWorkflowToolBinding,
                openToolExecutor: (sessionId, binding, step, options) => this.sessionManager.openWorkflowToolExecutor(sessionId, binding, step, options),
                resolveScriptToolsSandbox: (sessionId, opts) => this.sessionManager.resolveWorkflowScriptSandbox(sessionId, opts),
                openScriptSandbox: (sessionId, step) => this.sessionManager.openWorkflowScriptSandbox(sessionId, step),
                activitySlots: workerConcurrency,
                endSandboxCalls: (sessionId, mine) => this.sessionManager.endWorkflowRunSandboxCalls(sessionId, mine),
                // An owner-bound script's owner-token tool runs here, through the same entry point agent steps use.
                identityScriptTools: (() => {
                    const worker = this;
                    return {
                        ownerTool: (name: string) => (worker.toolRegistry.get(name) as any) ?? null,
                        // Display-only tree canvas: no credential is used.
                        canvas: (name: string, args: unknown, opts: { workflowSessionId: string }) =>
                            worker.sessionManager.runIdentityScriptCanvasTool(opts.workflowSessionId, name, args),
                    };
                })(),
                authorizeParentNotification: authorizeWorkflowParentNotification,
                notifyParent: notifyWorkflowParent,
                systemWorkflowPassHandlers: {
                    [TOOLS_SANDBOX_CLEANUP_REF]: cleanupPassHandler,
                },
                deleteSession: async (sessionId) => {
                    await this._catalog?.softDeleteSession(sessionId);
                    await this.factStore?.deleteSessionFactsForSession(sessionId);
                },
                ...(this._catalog.providers ? { decisionNodes: {
                    providerStore: this._catalog.providers,
                    providerFor: (qualifiedModel: string, providerInstanceId: string, providerUpdatedAt: string | null) =>
                        this._decisionProviderFor(qualifiedModel, providerInstanceId, providerUpdatedAt),
                } } : {}),
                spawnChildHost: createWorkflowHost,
                // This worker's agent host.
                agentNodes: milestone.workflowMilestoneAgentNodes({
                    catalog: this._catalog,
                    deploymentAgents: () => ({ userAgents: [...this._rawLoadedAgents], systemAgents: [...this._loadedSystemAgents] }),
                    clientOptions: { store: storage.duroxide.url, cmsSchema: storage.runtime.cmsSchema, ...internalClientConfig },
                    // Review L4: each child's client borrows this worker's provider, catalog and fact store.
                    shared: this._provider && this._catalog && this.factStore
                        ? { provider: this._provider, catalog: this._catalog, factStore: this.factStore } : null,
                    noteSessionSandboxKind: (sessionId, lifetimeId, kind) =>
                        this.sessionManager.noteSessionSandboxKind(sessionId, lifetimeId, kind),
                    resolveChildToolsSandbox: (parentSessionId, childOwner, parentLifetimeId) =>
                        this.sessionManager.resolveChildToolsSandboxForSpawn(parentSessionId, {
                            childOwner,
                            ...(parentLifetimeId ? { parentLifetimeId } : {}),
                        }),
                }),
            });
        }
        trace(`[worker] workflow scripts ${workflowScriptSettings.enabled ? "enabled" : "disabled"}`);

        // Auto-register sweeper tools if CMS is available
        if (this._catalog) {
            const sweeperClient = new Client(this._provider);
            const sweeperTools = createSweeperTools({
                catalog: this._catalog,
                duroxideClient: sweeperClient,
                factStore: this.factStore,
                duroxideSchema: storage.duroxide.schema,
                storeUrl: storage.duroxide.url,
            });
            this.registerTools(sweeperTools);

            // Auto-register Sandbox Manager cleanup tools ONLY when the manager is
            // planned on this Worker (non-null ToolsSandbox provider + management
            // agents enabled + CMS workflow store). Passing `workflowHost` from
            // `createWorkflowHost` wires both `tools_sandbox_cleanup_ensure` and
            // `tools_sandbox_cleanup_status` (with `readLatestMarkedRun` and the
            // controller probe). Never pass test-only `loaderOptions`.
            if (
                this._catalog.workflowStore
                && !(this.config as any).disableManagementAgents
                && this._hasNonNullToolsSandboxProvider()
            ) {
                const cleanupManagerClient = new Client(this._provider);
                const cleanupWorkflowHost = this.factStore
                    ? await createWorkflowHost(cleanupManagerClient)
                    : {
                        store: this._catalog.workflowStore(),
                        catalog: this._catalog,
                        duroxideClient: cleanupManagerClient,
                        scripts: workflowScriptSettings.enabled,
                        stepKinds: workflowStepKinds,
                    };
                const cleanupManagerTools = createToolsSandboxCleanupManagerTools({ catalog: this._catalog, workflowHost: cleanupWorkflowHost, fleetPool: this._workerPool });
                this.registerTools(cleanupManagerTools);
                const cleanupCatalog = this._catalog;
                this._ensureToolsSandboxCleanup = async () => {
                    const manager = await cleanupCatalog.getSession(SANDBOX_MANAGER_SESSION_ID);
                    if (!manager) return;
                    await ensureToolsSandboxCleanup({ catalog: cleanupCatalog, workflowHost: cleanupWorkflowHost, fleetPool: this._workerPool },
                        { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: manager.lifetimeId });
                };
            }
        }

        // Auto-register artifact tools (blob storage or local filesystem)
        if (this.artifactStore) {
            const artifactTools = createArtifactTools({ blobStore: this.artifactStore, catalog: this._catalog });
            // The write bundle attaches patch artifacts through the same store.
            if (this.sessionManager) this.sessionManager.artifactStore = this.artifactStore ?? null;
            this.registerTools(artifactTools);
        }

        // Regen-distiller service-session tools (archived-transcript pager).
        // Registered fleet-wide — any pod can host the distiller's turn — but
        // the tool self-gates at call time on the caller's CMS service columns.
        if (this.artifactStore && this._catalog) {
            this.registerTools(createDistillerTools({ catalog: this._catalog, blobStore: this.artifactStore }));
        }

        // Auto-register resource manager tools
        if (this._catalog) {
            const rmClient = new Client(this._provider);
            const rmTools = createResourceManagerTools({
                catalog: this._catalog,
                duroxideClient: rmClient,
                blobStore: this.blobStore,
                duroxideSchema: storage.duroxide.schema,
                cmsSchema: storage.runtime.cmsSchema,
            });
            this.registerTools(rmTools);
        }

        // ps_ avoids the Copilot CLI's native list_agents task-status tool.
        // Listing uses the same owner and copy resolution as spawn_agent.
        const listAgentsTool = createAgentDiscoveryTool({
            // Same identities/owners/order as the raw spawn definitions,
            // with MCP references already reduced to their admitted grants.
            getUserAgents: () => this._loadedAgents,
            getSystemAgents: () => this._loadedSystemAgents,
            // A package agent's workflow interface, from its installed version's install manifest (only a schemaVersion 5
            // package exports one; a Workflow's publication checks an agent state that names the agent against it).
            getWorkflowInterface: (agent) => typeof agent?.packageId === "string" && typeof agent?.name === "string"
                ? this._packageWorkflowInterfaces.get(packageAgentKey(agent.packageId, agent.name)) : undefined,
            getCallerOwnerKey: async (sessionId) => {
                if (!this._catalog || !sessionId) return null;
                const owner = await resolveEffectiveSpawnOwner((id) => this._catalog!.getSession(id), sessionId);
                return owner?.provider && owner?.subject ? `${owner.provider}\u0001${owner.subject}` : null;
            },
        });
        this.registerTools([listAgentsTool]);
        // The owner-token path for tools that act as the user, only when the flag, token store, token resources and key
        // provider all admit it. Without it an owner-bound session refuses those tools (never the deployment's own credentials).
        // An expired sign-in with no open tab pauses the session's turn rather than only failing the tool.
        registerBuiltinDelegatedCredentialProvidersForStartup();
        const identityUserDelegation = createIdentityUserDelegation({
            catalog: this._catalog as any,
            brokerOptions: {
                onSignInExpired: (sessionId: string) => this.sessionManager.abortWarmSessionTurn(sessionId, { reason: "identity sign-in expired" }),
                onApprovalWaiting: (sessionId: string) => this.sessionManager.abortWarmSessionTurn(sessionId, { reason: "identity approval waiting" }),
            },
        });
        this._identityUserDelegation = identityUserDelegation;
        if (this._identityUserDelegation && attachIdentityToolDelegates(this.toolRegistry.values(), this._identityUserDelegation)) {
            this._pushMergedToolRegistry();
        }
        if (this._identityUserDelegation && this._mcpCredentialTargets.size > 0) {
            const delegation = this._identityUserDelegation;
            this._identityMcpRelayWhenReady = () =>
                (this._identityMcpRelay ??= createIdentityMcpRelayHost({
                    delegation,
                    // Every relayed request needs its call's live grant; the call's row is decided again for the session's
                    // trusted caller, and the session's owner must be the grant's.
                    callerIdentity: (sessionId) => this.sessionManager.mcpCallerIdentityId(sessionId),
                    sessionOwner: (sessionId) => this.sessionManager.mcpSessionOwner(sessionId),
                }));
        }
        // The registered tools are final here: bind the tool identity rows to them before anything is served.
        this._validateToolIdentities("start");
        // Tool classes and the MCP catalog are final here: publish which named agents may run as you.
        await this._publishRunAsMeEligibility();

        // Runtime.start resolves after native initialization; dispatch continues
        // in the background. Await it so stop cannot close the catalog while a
        // delayed native start is still creating dispatchers against that store.
        this._runtimeStartup = this.runtime.start();
        try {
            await this._runtimeStartup;
        } catch (err) {
            if (!this._stopRequested) await this.stop();
            throw err;
        }
        if (this._stopRequested) return;
        trackDuroxideRuntime(this.runtime);
        this._started = true;
        this._logToolIdentityInventory(new Map([...this._agentPackageTools, ...this.toolRegistry]));
        this._startProviderPolling();

        // Autonomous eviction clock (lifecycle protocol §3.4): local session
        // state is a cache. Sessions idle past the hold window + margin are
        // reclaimed locally (committed → delete; legacy → dehydrate) with no
        // orchestration coordination — the next runTurn self-validates.
        const rawEvictMs = Number.parseInt(process.env.PILOTSWARM_SESSION_EVICT_MS || "", 10);
        const evictAfterMs = Number.isFinite(rawEvictMs) ? rawEvictMs : 2_100_000; // 35 min
        if (evictAfterMs > 0 && this.sessionStore) {
            this._evictionTimer = setInterval(() => {
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep
                void this.sessionManager.sweepIdleSessions(evictAfterMs)
                    .then((count) => {
                        if (count > 0) {
                            console.error(`[PilotSwarmWorker] eviction sweep reclaimed ${count} idle session(s)`);
                        }
                    })
                    .catch((err: any) => {
                        console.warn(`[PilotSwarmWorker] eviction sweep failed: ${err?.message ?? err}`);
                    });
            }, Math.min(evictAfterMs, 300_000));
            this._evictionTimer.unref?.();
        }

        // One configuration timer for every CMS worker. Zero still disables
        // package refresh, but cannot disable feature-policy convergence.
        this._startConfigurationPolling();

        await new Promise(r => setTimeout(r, 200));

        // Auto-start system agents defined in plugins (idempotent), but do not
        // block worker.start() on the bootstrap race. The portal should become
        // interactive even if first-run system-agent startup is slow.
        // Provider routing was refreshed above, before the runtime started.
        this._reconcileProvidersAndSystemAgents(false);
    }

    async stop(): Promise<void> {
        this._stopRequested = true;
        // Before the runtime drain: a turn the drain cancels from here on is cut, not saved (session-proxy runTurn).
        this.sessionManager.beginDrain();
        if (typeof this._abortToolsSandboxCleanupPasses === "function") {
            this._abortToolsSandboxCleanupPasses("Worker stopping.");
        }
        this._stopProviderPolling();
        if (this._evictionTimer) {
            clearInterval(this._evictionTimer);
            this._evictionTimer = null;
        }
        if (this._agentPackagesTimer) {
            clearInterval(this._agentPackagesTimer);
            this._agentPackagesTimer = null;
        }
        await this._featureFlags?.stop();
        if (this._spawnSdkClient) {
            const clientPromise = this._spawnSdkClient;
            this._spawnSdkClient = null;
            try { await (await clientPromise).stop(); } catch {}
        }
        if (this._eventLoopHist) {
            this._eventLoopHist.disable();
            this._eventLoopHist = null;
        }
        const rawShutdownTimeoutMs = Number.parseInt(
            process.env.PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS || "",
            10,
        );
        const shutdownTimeoutMs = Number.isFinite(rawShutdownTimeoutMs) && rawShutdownTimeoutMs >= 0
            ? rawShutdownTimeoutMs
            : 5000;
        if (this.runtime) {
            // Native shutdown before startup settles can observe no runtime
            // and return, leaving a dispatcher that starts after its stores close.
            // Startup errors propagate through start(); teardown still runs.
            try { await this._runtimeStartup; } catch {}
            untrackDuroxideRuntime(this.runtime);
            await this.runtime.shutdown(shutdownTimeoutMs);
            this.runtime = null;
            this._runtimeStartup = null;
        }
        this._toolsSandboxCleanupPassHandler = null;
        // Stop fetching first, then let any already-admitted bootstrap finish
        // while the catalog/provider it uses are still open.
        await this._providerReconciliation;
        await this.sessionManager.shutdown();
        this._identityMcpRelayWhenReady = () => null;
        this._identityMcpRelay?.closeAll();
        this._identityMcpRelay = null;
        // After the runtime drained its activities, so a Stop that arrives
        // during a graceful drain still reaches running turns.
        if (this._turnControlHub) {
            this.sessionManager.setTurnControlHub(null);
            await this._turnControlHub.stop();
            this._turnControlHub = null;
        }
        if (typeof this._awaitInFlightToolsSandboxCleanupPasses === "function") {
            await this._awaitInFlightToolsSandboxCleanupPasses(shutdownTimeoutMs);
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCancelDrain.tla AwaitCancelMarks, CloseCatalog
        if (typeof this._awaitPendingToolsSandboxCancelMarks === "function") {
            await this._awaitPendingToolsSandboxCancelMarks(Math.min(shutdownTimeoutMs, 5_000));
        }
        if (this._catalog) {
            try { await this._catalog.close(); } catch {}
            this._catalog = null;
        }
        if (this.factStore) {
            // NOTE: deliberately NOT calling stopEmbedder() here. The durable
            // embed loop is a SHARED, fleet-wide resource (one per schema inside
            // HorizonDB via pg_durable); stopping it on a single worker's
            // shutdown would halt embedding for every other worker and survive a
            // rolling restart as a stopped loop. It is started idempotently on
            // boot and only ever stopped by an explicit operator action.
            try { await this.factStore.close(); } catch {}
            this.factStore = null;
        }
        if (this.graphStore) {
            try { await this.graphStore.close(); } catch {}
            this.graphStore = null;
        }
        this._provider = null;
        this._started = false;
        this._loggedDisabledMgmtWithProviderError = false;
    }

    /**
     * Graceful drain (lifecycle protocol §3.8):
     *   1. Stop fetching — duroxide's shutdown cancels its pollers, so
     *      dispatch slots finish their in-flight item and claim nothing new.
     *   2. Finish in-flight — running turns complete within the drain
     *      budget; their snapshot commits land inside the runTurn activity.
     *      (duroxide returns as soon as in-flight work drains; turns still
     *      running at the end of the budget are aborted — crash semantics,
     *      lossless for every committed turn. The result of a model run that
     *      returns once the session manager's shutdown has begun is not
     *      saved; see SessionManager.shutdownCount.)
     *   3. Evict all — purely local for sessions with a committed marker
     *      (the store already holds their state); legacy dehydrate for
     *      unmarked sessions whose local files may be the only copy.
     *   4. Exit — anything still leased lapses within the duroxide session
     *      lock timeout.
     *
     * Bounded (FU-11): every step races one deadline, the drain budget plus
     * PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS (15 s by default) for the release
     * and the closes. A step still waiting then (a database or blob call that
     * hangs, as under a cluster DNS fault) is left behind and this returns,
     * so the caller exits whatever the database does. The configuration and
     * heartbeat timer stops once the runtime has drained.
     */
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Sweep, Crash
    async gracefulShutdown(): Promise<void> {
        this._stopRequested = true;
        // Before the runtime drain: a turn the drain cancels from here on is cut, not saved (session-proxy runTurn).
        this.sessionManager.beginDrain();
        if (typeof this._abortToolsSandboxCleanupPasses === "function") {
            this._abortToolsSandboxCleanupPasses("Worker draining.");
        }
        this._stopProviderPolling();
        const rawDrainMs = Number.parseInt(process.env.PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS || "", 10);
        const drainBudgetMs = Number.isFinite(rawDrainMs) && rawDrainMs >= 0 ? rawDrainMs : 60_000;
        const rawGraceMs = Number.parseInt(process.env.PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS || "", 10);
        const graceMs = Number.isFinite(rawGraceMs) && rawGraceMs >= 0 ? rawGraceMs : 15_000;
        const deadline = Date.now() + drainBudgetMs + graceMs;
        // One step of the shutdown, waited for until the deadline at most; a failure is the step's own to report.
        // `capMs`: a step's own shorter limit, if any; the earlier of it and the deadline applies (review RT-D4).
        const bounded = async (step: string, work: () => Promise<unknown>, capMs: number | null = null): Promise<void> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const untilDeadline = Math.max(0, deadline - Date.now());
            const limitMs = capMs === null ? untilDeadline : Math.min(capMs, untilDeadline);
            const late = await Promise.race([
                Promise.resolve().then(work).then(() => false, (err: any) => {
                    console.warn(`[PilotSwarmWorker] shutdown: ${step} failed: ${err?.message ?? err}`);
                    return false;
                }),
                new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(true), limitMs);
                    timer.unref?.();
                }),
            ]);
            if (timer) clearTimeout(timer);
            if (late) {
                console.error(limitMs < untilDeadline
                    ? `[PilotSwarmWorker] shutdown: ${step} did not finish within ${limitMs}ms; going on without it`
                    : `[PilotSwarmWorker] shutdown: ${step} did not finish by the drain deadline; exiting without it`);
            }
        };

        // Advertise draining before the runtime drain so operators see the
        // phase for the duration of the drain window. Best-effort AND
        // bounded: a black-holed CMS socket must not eat the drain budget
        // (SIGKILL at grace-period expiry would crash in-flight turns).
        // Review RT-D4: under the shared deadline too (the earlier of its own 5 s and the deadline), its timer cleared.
        this._workerPhase = "draining";
        if (this._agentPackagesCacheDir) {
            await bounded("the draining report", () => this._reportAgentWorkerState(), 5_000);
        }

        if (this.runtime) {
            const runtime = this.runtime;
            console.error(`[PilotSwarmWorker] draining: waiting up to ${drainBudgetMs}ms for in-flight turns...`);
            await bounded("the runtime drain", async () => {
                try { await this._runtimeStartup; } catch {}
                untrackDuroxideRuntime(runtime);
                await runtime.shutdown(drainBudgetMs);
            });
            this.runtime = null;
            this._runtimeStartup = null;
        }
        // The heartbeat (configuration poll) and the eviction clock stop here, not at stop(): a release that hangs
        // must not keep a draining worker reporting itself.
        if (this._agentPackagesTimer) {
            clearInterval(this._agentPackagesTimer);
            this._agentPackagesTimer = null;
        }
        if (this._evictionTimer) {
            clearInterval(this._evictionTimer);
            this._evictionTimer = null;
        }

        // Session workspaces: idle workspace sessions tell their provider
        // they left before this worker goes (section 4.5). Sessions whose
        // turn the drain cut are skipped; the provider sees the dead holder
        // at the next attach.
        await bounded("the workspace release", async () => {
            try {
                const released = await this.sessionManager.releaseIdleWorkspaces({
                    reason: "worker_shutdown",
                    workerNodeId: this.config.workerNodeId ?? os.hostname(),
                });
                if (released > 0) console.error(`[PilotSwarmWorker] drain released ${released} workspace session(s)`);
            } catch (err: any) {
                console.warn(`[PilotSwarmWorker] drain workspace release failed: ${err?.message ?? err}`);
            }
        });

        // Release everything this worker served, via the same lock-aware
        // sweep the eviction clock uses: committed sessions are deleted
        // locally (the store holds their state), unmarked legacy sessions
        // dehydrate (with the versioned-snapshot fence), and sessions whose
        // aborted turns still hold their run-turn lock are SKIPPED — their
        // dirs must not be deleted or archived out from under a still-
        // running body; the post-deploy retry self-validates instead.
        if (this.sessionStore) {
            await bounded("the release sweep", async () => {
                try {
                    const released = await this.sessionManager.sweepIdleSessions(1);
                    console.error(`[PilotSwarmWorker] drain released ${released} warm session(s)`);
                } catch (err: any) {
                    console.warn(`[PilotSwarmWorker] drain release sweep failed: ${err?.message ?? err}`);
                }
            });
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCancelDrain.tla AwaitCancelMarks, CloseCatalog
        await bounded("closing the worker", () => this.stop());
    }

    /** Destroy a session on this worker. */
    async destroySession(sessionId: string): Promise<void> {
        await this.sessionManager.destroySession(sessionId);
    }

    // ─── Internal ────────────────────────────────────────────

    /**
     * Load plugin contents from SDK bundled plugins + app plugin directories.
     *
    * Tiered loading order:
     *   1. system/  — SDK core (always loaded: base system prompt, html-visuals skill)
     *   2. mgmt/    — SDK management agents (loaded unless disableManagementAgents is true)
    *   3. default-agents/ — optional SDK user agents, read into a separate registry
    *   4. app      — Consumer-provided plugin dirs (from pluginDirs option)
    *   5. direct   — Inline config (skillDirectories, customAgents, mcpServers options)
     *
     * Agents merge by name (later tiers override earlier).
     * Skills: every dir is read, but the registry is keyed by skill NAME, so a
     *   later tier replaces an earlier skill of the same name. A registered
     *   skill only reaches a prompt if some agent declares it in `skills:`
     *   (see _applyDeclaredAgentSkills) — there is no discovery path.
     * MCP servers merge by name (later tiers override earlier).
     */
    // ─── Agent packages (docs/proposals/agent-packages.md) ────────

    /**
     * Reset every plugin-derived structure IN PLACE so the shared references
     * held by SessionManager (workerDefaults) and the activity layer
     * (registerActivities args) observe the reload. Reassigning any of these
     * would strand a consumer on a stale snapshot — see the field comments.
     */
    private _getCapabilitySources(): CapabilitySource[] {
        const sources = this._capabilitySources.map(source => {
            const tools = source.packageId ? this._agentPackageToolsByPackage.get(source.packageId) ?? new Map() : source.tools;
            return { ...source, tools, artifacts: [...source.artifacts, ...[...tools.values()].map(tool => ({
                kind: "tool" as const, name: tool.name, description: tool.description ?? "" }))] };
        });
        // Deployment-registered tools already have deployment-wide selectable semantics.
        const tools = new Map(this.toolRegistry);
        if (tools.size) sources.push({ id: STATIC_REGISTERED_TOOLS_SOURCE_ID, name: "Deployment tools", source: "static", scope: "shared",
            revision: capabilityHash([...tools.values()].map(t => ({ name: t.name, description: t.description, parameters: t.parameters }))),
            tools, mcpServers: {}, artifacts: [...tools.values()].map(t => ({ kind: "tool", name: t.name, description: t.description ?? "" })) });
        return sources;
    }

    /** The SDK can discover skill dirs itself, so V2 must filter this path too. */
    private _getBaseV2SkillDirectories(owner: { provider: string; subject: string } | null): string[] {
        return this._loadedSkillDirs.filter(dir => {
            const provenance = this._packageDirOwners.get(path.resolve(path.dirname(dir)));
            if (!provenance) return true; // Deployment or direct configuration.
            return Boolean(owner && provenance.owner?.provider === owner.provider && provenance.owner.subject === owner.subject);
        });
    }

    private _resetLoadedPluginState(): void {
        this._capabilitySources.length = 0;
        this._pinnedCapabilitySources.clear();
        this._agentPackageMcpServersByPackage.clear();
        this._loadedSkillDirs.length = 0;
        this._loadedSkills.clear();
        this._loadedSkillsAll.length = 0;
        this._rawLoadedAgents.length = 0;
        this._loadedAgents.length = 0;
        this._loadedSystemAgents.length = 0;
        this._loadedSystemWorkflows?.clear();
        this._availableBundledAgents.clear();
        for (const key of Object.keys(this._loadedMcpServers)) delete this._loadedMcpServers[key];
        for (const key of Object.keys(this._agentMcpServers)) delete this._agentMcpServers[key];
        for (const key of Object.keys(this._agentPromptLookup)) delete this._agentPromptLookup[key];
        this._defaultMcpServerNames.length = 0;
        this._mcpAllowedAgents.clear();
        this._mcpIdentityContexts.clear();
        this._mcpCredentialTargets.clear();
        this._deploymentMcpNames.clear();
        this._baseAgentMcpDecl = { refs: [], inherit: false };
        this._directConfigMcpNames = [];
        this._frameworkBasePrompt = null;
        this._appDefaultPrompt = null;
        this._frameworkBaseToolNames.length = 0;
        this._appDefaultToolNames.length = 0;
        this._frameworkBaseDescriptor = null;
        this._appDefaultDescriptor = null;
        this._sessionPolicy = null;
    }

    /**
     * Install (or re-install) registry agent packages and swap them into the
     * live catalog. Startup calls this once before the runtime exists; the
     * epoch poll calls it forever after. Never throws: a registry outage or
     * a broken package degrades to "packages unchanged/quarantined", never
     * to a dead worker.
     *
     * SessionManager adopts one package snapshot per turn. Handler-only changes
     * re-register in place; changed prompts, declarations or MCP grants recreate
     * the warm CLI handle at the next turn boundary.
     */
    private _startConfigurationPolling(): void {
        if (!this._catalog || this._agentPackagesTimer) return;
        void this._reportAgentWorkerState();
        this._agentPackagesTimer = setInterval(() => {
            void this.refreshWorkerConfiguration();
        }, this._configurationPollMs());
        this._agentPackagesTimer.unref?.();
    }

    /**
     * The session ids this worker creates for its system agents. Left out
     * when the agents' parent graph cannot be resolved; then the removal
     * check falls back to the agent ids. Never throws: a failed heartbeat
     * would make the worker look dead.
     */
    private _systemSessionIds(): { sessions?: string[] } {
        try {
            return { sessions: resolveSystemAgentSessionPlans(this._loadedSystemAgents).map((plan) => plan.sessionId) };
        } catch {
            return {};
        }
    }

    /** How often the worker refreshes its configuration and sends its heartbeat. */
    private _configurationPollMs(): number {
        return this._agentPackagesRefreshMs > 0 ? this._agentPackagesRefreshMs : 20_000;
    }

    async refreshWorkerConfiguration(): Promise<void> {
        await Promise.allSettled([
            (async () => {
                await this._featureFlags?.pollRevisionsAndRefresh();
                await this._reportAgentWorkerState();
            })(),
            this._agentPackagesRefreshMs > 0 ? this.refreshAgentPackages() : Promise.resolve(),
        ]);
    }

    async refreshAgentPackages(opts: { force?: boolean } = {}): Promise<void> {
        if (!this._agentPackagesCacheDir || !this._catalog || !this.artifactStore) return;
        if (this._agentPackagesRefreshing) return;
        this._agentPackagesRefreshing = true;
        try {
            const currentEpoch = await this._catalog.agentRegistryEpoch();
            if (!opts.force && currentEpoch === this._agentPackagesEpoch) {
                return;
            }

            const result = await installAgentPackages({
                catalog: this._catalog,
                artifactStore: this.artifactStore,
                cacheDir: this._agentPackagesCacheDir,
            });
            // Workflow package pins (R18): the exact earlier revisions that sessions here are bound to, each in a
            // cache of its own beside the active versions (ensurePinnedAgentPackageRevision). None unless one was asked for.
            const pinnedRevisions: Array<InstalledAgentPackage & { pinnedOf: string }> = [];
            const livePackages = new Map<string, InstalledAgentPackage>(result.packages.map((p): [string, InstalledAgentPackage] => [p.packageId, p]));
            for (const entry of this._retainedPackageRevisions.values()) {
                // A disabled or deleted package serves no revision; a served one has its package's current scope and owner.
                const live = livePackages.get(entry.pinnedOf);
                if (!live) continue;
                const installed = await installAgentPackageEntry({ ...entry, scope: live.scope, owner: live.owner },
                    `${this._agentPackagesCacheDir}-pinned`, this.artifactStore);
                pinnedRevisions.push({ ...installed, pinnedOf: entry.pinnedOf });
            }

            // Import worker modules BEFORE the swap; an import failure
            // quarantines the whole package (prompts included) so a package
            // never half-loads.
            //
            // Two registries on purpose. The flat map keeps the historical
            // "any session can name any tool" behavior, but two enabled
            // packages may ship the SAME tool name (scope shadowing publishes
            // a private copy next to the shared one) — there the flat map has
            // one arbitrary winner. The per-package map lets tool resolution
            // hand each session the handler from the copy its agent bound to.
            const packageTools = new Map<string, Tool<any>>();
            const packageToolsByPackage = new Map<string, Map<string, Tool<any>>>();
            for (const pkg of result.packages) {
                if (pkg.status !== "ok" || !pkg.workerModulePath) continue;
                try {
                    const tools = (await loadAgentPackageTools(pkg, { workerNodeId: this.config.workerNodeId }))
                        .map((tool: any) => markPackageTool(tool, (pkg as { pinnedOf?: string }).pinnedOf ?? pkg.packageId));
                    const collision = findReservedPackageToolName(
                        tools.map((tool: any) => String(tool?.name || "")),
                        [
                            ...ManagedSession.systemToolDefs().map((tool: any) => String(tool.name)),
                            ...ManagedSession.subAgentToolDefs().map((tool: any) => String(tool.name)),
                            ...this._frameworkBaseToolNames,
                            ...this._appDefaultToolNames,
                        ],
                        this.toolRegistry.keys(),
                    );
                    if (collision) {
                        pkg.status = "error";
                        pkg.error = `package tool name is reserved: package tool "${collision}" conflicts with a reserved platform or deployment tool`;
                        continue;
                    }
                    const ownMap = new Map<string, Tool<any>>();
                    for (const tool of tools) {
                        packageTools.set((tool as any).name, tool);
                        ownMap.set((tool as any).name, tool);
                    }
                    if (ownMap.size > 0) packageToolsByPackage.set(pkg.packageId, ownMap);
                } catch (error: any) {
                    pkg.status = "error";
                    pkg.error = `worker-module import failed: ${String(error?.message ?? error)}`;
                }
            }
            // A pinned revision's handlers go only to the sessions bound to it (its pinned id), never to the flat map.
            for (const pkg of pinnedRevisions) {
                if (pkg.status !== "ok" || !pkg.workerModulePath) continue;
                try {
                    const tools = (await loadAgentPackageTools(pkg, { workerNodeId: this.config.workerNodeId }))
                        .map((tool: any) => markPackageTool(tool, (pkg as { pinnedOf?: string }).pinnedOf ?? pkg.packageId));
                    const collision = findReservedPackageToolName(
                        tools.map((tool: any) => String(tool?.name || "")),
                        [
                            ...ManagedSession.systemToolDefs().map((tool: any) => String(tool.name)),
                            ...ManagedSession.subAgentToolDefs().map((tool: any) => String(tool.name)),
                            ...this._frameworkBaseToolNames,
                            ...this._appDefaultToolNames,
                        ],
                        this.toolRegistry.keys(),
                    );
                    if (collision) {
                        pkg.status = "error";
                        pkg.error = `package tool name is reserved: package tool "${collision}" conflicts with a reserved platform or deployment tool`;
                        continue;
                    }
                    const ownMap = new Map<string, Tool<any>>(tools.map((tool: any): [string, Tool<any>] => [String(tool.name), tool]));
                    if (ownMap.size > 0) packageToolsByPackage.set(pkg.packageId, ownMap);
                } catch (error: any) {
                    pkg.status = "error";
                    pkg.error = `worker-module import failed: ${String(error?.message ?? error)}`;
                }
            }
            for (const pkg of pinnedRevisions) {
                if (pkg.status !== "ok") console.warn(`[PilotSwarmWorker] pinned agent package revision "${pkg.name}@${pkg.semver}" is not served: ${pkg.error}`);
            }
            // The active versions first: a pinned revision never wins a load-order tie.
            const okDirs = [...result.packages, ...pinnedRevisions].filter((p) => p.status === "ok").map((p) => p.dir);

            // Which installed dir came from which package OWNER.
            //
            // The install manifest is deliberately unfiltered — workers hold
            // every enabled package, including other users' private ones — so
            // the ONLY thing that can keep a user-scope agent private is
            // knowing who owns it at resolution time. Without this map the
            // provenance is lost the moment a package becomes "just another
            // plugin dir", and every loaded agent looks equally public.
            // Key by the RESOLVED absolute dir: _loadPluginDir looks provenance
            // up with path.resolve(pluginDir), so an unresolved key here would
            // miss whenever the cache dir is relative — silently demoting every
            // package agent to a deployment agent and disabling fail-closed
            // privacy, MCP qualification, and skill scoping all at once.
            const packageDirOwners = new Map<string, PackageDirProvenance>();
            for (const p of result.packages) {
                if (p.status === "ok") packageDirOwners.set(path.resolve(p.dir), { packageId: p.packageId, revision: p.sha256, scope: p.scope, owner: p.owner });
            }
            for (const p of pinnedRevisions) {
                if (p.status !== "ok") continue;
                packageDirOwners.set(path.resolve(p.dir), { packageId: p.packageId, revision: p.sha256, scope: p.scope, owner: p.owner, pinnedOf: p.pinnedOf });
            }
            // The interfaces the active versions export (a pinned revision's agents are not listed). Checked when they are read.
            const packageWorkflowInterfaces = new Map<string, unknown>();
            for (const p of result.packages) {
                const agents = p.status === "ok" ? (p.manifest as { agents?: unknown })?.agents : undefined;
                if (!Array.isArray(agents)) continue;
                for (const agent of agents) {
                    if (agent && typeof agent === "object" && typeof agent.name === "string" && agent.workflowInterface !== undefined) {
                        packageWorkflowInterfaces.set(packageAgentKey(p.packageId, agent.name), agent.workflowInterface);
                    }
                }
            }
            this._packageDirOwners = packageDirOwners;
            this._packageWorkflowInterfaces = packageWorkflowInterfaces;

            // Synchronous swap — no await between reset and reload, so no
            // turn can observe the intermediate empty state.
            this._resetLoadedPluginState();
            this.config.pluginDirs = [...this._basePluginDirs, ...okDirs];
            this._loadPlugins();
            this._publishMcpPolicy("refresh");
            this._agentPackageTools = packageTools;
            this._agentPackageToolsByPackage = packageToolsByPackage;
            // The new package tools bind to their own rows before they are offered (no await in between).
            this._validateToolIdentities("refresh");
            this._pushMergedToolRegistry();
            // A package was enabled, published or pinned (the registry epoch moved): recompute the published eligibility.
            await this._publishRunAsMeEligibility();

            this._agentPackagesEpoch = result.epoch;
            // Heartbeat state keys by name for the common case, but two
            // packages CAN share a name (scope shadowing). Collapsing those
            // to one row hid exactly the collision an operator needs to see —
            // duplicated names get a qualified key instead.
            const installedNameCounts = new Map<string, number>();
            for (const p of result.packages) {
                installedNameCounts.set(p.name, (installedNameCounts.get(p.name) ?? 0) + 1);
            }
            this._agentPackagesInstalled = Object.fromEntries(result.packages.map((p) => [
                (installedNameCounts.get(p.name) ?? 0) > 1
                    ? `${p.name}#${p.scope}${p.scope === "user" && p.owner ? `:${p.owner.subject.slice(0, 8)}` : ""}`
                    : p.name,
                { semver: p.semver, sha256: p.sha256, status: p.status, ...(p.error ? { error: p.error } : {}) },
            ]));
            const failed = result.packages.filter((p) => p.status === "error");
            console.log(
                `[PilotSwarmWorker] agent packages @ epoch ${result.epoch}: ` +
                `${okDirs.length} installed${failed.length ? `, ${failed.length} quarantined (${failed.map((p) => p.name).join(", ")})` : ""}`,
            );
            for (const pkg of failed) {
                console.warn(`[PilotSwarmWorker] agent package "${pkg.name}@${pkg.semver}" quarantined: ${pkg.error}`);
            }
            this._agentPackagesRefreshError = null;
        } catch (error: any) {
            // Recorded into the heartbeat's state so a stuck worker is
            // diagnosable from the registry (actual epoch lags + lastError),
            // not just from this pod's logs.
            this._agentPackagesRefreshError = String(error?.message ?? error);
            console.warn(`[PilotSwarmWorker] agent-package refresh failed (will retry on next poll): ${error?.message ?? error}`);
        } finally {
            // The heartbeat is the worker's PRESENCE, not a success report:
            // it must fire on the unchanged path, the converge path, and the
            // install-failure path alike, or a worker becomes invisible
            // exactly when it is unhealthy. Awaited so fleet truth is durable
            // once a refresh resolves; never throws.
            await this._reportAgentWorkerState();
            this._agentPackagesRefreshing = false;
        }
    }

    /**
     * Workflow package pins (R18; design 03 package agents, test plan T070):
     * make the exact earlier revision that `pinnedPackageId` names
     * (agent-package-pins.ts) servable on this worker, and say whether it is.
     *
     * The revision must still be in the registry, and its package must still
     * be installable (enabled and not deleted): its current install entry
     * gives the scope and owner, and the registry's version list the exact
     * version by content hash. It is installed into a cache of its own, beside
     * the active version and never in its place, and kept for every later
     * refresh. Its agents serve only sessions bound to the pinned id: they are
     * nobody's default copy, discovery does not list them, and their tools,
     * skills and MCP servers stay with the revision. A revision that is gone,
     * or a package that is disabled or deleted, is not served (false), and a
     * session bound to it fails as any unavailable bound package does.
     */
    async ensurePinnedAgentPackageRevision(pinnedPackageId: string): Promise<boolean> {
        const pinned = parsePinnedAgentPackageId(pinnedPackageId);
        if (!pinned) return false;
        if (this._pinnedRevisionLoaded(pinnedPackageId)) return true;
        if (!this._agentPackagesCacheDir || !this._catalog || !this.artifactStore) return false;
        if (!this._retainedPackageRevisions.has(pinnedPackageId)) {
            const manifest = await this._catalog.getAgentPackagesInstallManifest();
            const active = manifest.find((entry) => entry.packageId === pinned.packageId);
            if (!active) return false;
            const detail = await this._catalog.getAgentPackage(active.name, null, true,
                { scope: active.scope, owner: active.scope === "user" ? active.owner : null });
            const version = detail?.packageId === pinned.packageId
                ? detail.versions.find((candidate) => candidate.sha256 === pinned.sha256)
                : undefined;
            if (!version) return false;
            this._retainedPackageRevisions.set(pinnedPackageId, {
                packageId: pinnedPackageId, pinnedOf: pinned.packageId, name: active.name, scope: active.scope, owner: active.owner,
                semver: version.semver, sha256: version.sha256, sizeBytes: version.sizeBytes, artifactFilename: version.artifactFilename,
                manifest: version.manifest,
            });
        }
        // One refresh at a time: wait out one in flight (bounded), then reload with the revision.
        for (let waited = 0; this._agentPackagesRefreshing && waited < 60_000; waited += 25) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await this.refreshAgentPackages({ force: true });
        return this._pinnedRevisionLoaded(pinnedPackageId);
    }

    private async getWorkflowCapabilitySnapshot(binding: WorkflowToolBinding, labels?: WorkflowToolLabels, load = true,
        checked?: WorkflowCapabilitySnapshot) {
        if (!this._catalog) throw new Error("Workflow package registry is unavailable.");
        const loadSource = async (id: string, revision: string) => {
            const pinnedId = `${id}@${revision}`;
            if (!await this.ensurePinnedAgentPackageRevision(pinnedId)) {
                throw new Error(`Pinned package '${id}' revision '${revision}' could not be loaded; retry the operation.`);
            }
            const source = this._pinnedCapabilitySources.get(pinnedId);
            if (!source) throw new Error(`Pinned package '${id}' revision '${revision}' has no loaded capability source; retry the operation.`);
            return { ...source, tools: this._agentPackageToolsByPackage.get(pinnedId) ?? new Map() };
        };
        if (load && checked) return checked.loadSources ? checked.loadSources(loadSource) : checked;
        return resolveWorkflowCapabilitySnapshot(binding, labels, this._catalog, this._getCapabilitySources(),
            load ? loadSource : undefined);
    }

    private _pinnedRevisionLoaded(pinnedPackageId: string): boolean {
        for (const provenance of this._packageDirOwners.values()) {
            if (provenance.packageId === pinnedPackageId && provenance.pinnedOf !== undefined) return true;
        }
        return false;
    }

    /** Stable registry identity: configured workerNodeId, else host#pid. */
    private get _registryWorkerId(): string {
        return this.config.workerNodeId || `${os.hostname()}#${process.pid}`;
    }

    private get _workerPool(): string {
        return this.config.workerPool
            || process.env.PILOTSWARM_WORKER_POOL
            || (process.env.KUBERNETES_SERVICE_HOST ? "aks-default" : "default");
    }

    /** The catalog and flags that decide whether an agent may run as you on this worker. */
    private _runAsMeEligibilityOptions(identityId?: string | null): RunAsMeEligibilityOptions {
        const catalog: Record<string, RunAsMeCatalogEntry> = {};
        for (const name of this._deploymentMcpNames) {
            const allowed = this._mcpAllowedAgents.get(name);
            const target = this._mcpCredentialTargets.get(name);
            catalog[name] = {
                identityContexts: [...(this._mcpIdentityContexts.get(name) ?? [])],
                ...(Array.isArray(this._loadedMcpServers[name]?.tools) ? { tools: [...this._loadedMcpServers[name].tools] } : {}),
                ...(allowed ? { allowedAgents: [...allowed] } : {}),
                ...(target ? { credentialTarget: target } : {}),
                ...(this._defaultMcpServerNames.includes(name) ? { default: true } : {}),
            };
        }
        // One identity is judged by what it declares; no identity named: by the most restrictive value of all owner-bound ones.
        const features = identityId ? registeredIdentityFeatures(identityId) : ownerBoundIdentitiesFeatures();
        const delegated = this._identityUserDelegation != null;
        return { catalog, ...(identityId ? { identityIds: [identityId] } : {}), flags: { canvas: features.canvas === true, workflows: features.workflows === true, facts: features.facts === "on",
            canvasKv: features.canvasKv === true, canvasApps: features.canvasApps === true, delegatedApp: delegated, relay: delegated } };
    }

    /** The named agents a person can start, with what they declare (system, base and pinned copies excluded). */
    private _runAsMeAgentDefs(withPinned = false): RunAsMeAgentDef[] {
        const bare = (name: string) => name.replace(/^custom:/, "");
        return this._rawLoadedAgents
            .filter((agent: any) => agent.name !== "default" && !agent.system && (withPinned || !agent.pinnedRevision)
                && (agent.promptLayerKind ?? "app-agent") === "app-agent")
            .map((agent: any) => {
                // The servers this exact copy resolves, as sessions bound to it get them (package servers included).
                const mcpKey = agent.packageId ? packageAgentKey(agent.packageId, agent.name)
                    : agent.namespace ? `${agent.namespace}:${agent.name}` : agent.name;
                const resolved = this._agentMcpServers[mcpKey] ?? (agent.packageId ? undefined : this._agentMcpServers[agent.name]);
                return {
                    name: agent.name,
                    namespace: agent.namespace,
                    packageId: agent.packageId,
                    packageScope: agent.packageScope,
                    // A tool ceiling is the most the agent's sessions are offered, so it is what is judged.
                    tools: Array.isArray(agent.toolCeiling)
                        ? (agent.tools ? agent.tools.filter((name: string) => agent.toolCeiling.some((allowed: string) => bare(allowed) === bare(name))) : [...new Set(agent.toolCeiling.map(bare))])
                        : agent.tools ?? null,
                    mcpServers: agent.mcpServers ?? null,
                    inheritDefaultMcpServers: agent.inheritDefaultMcpServers === true,
                    resolvedMcpServers: Object.keys(resolved ?? {}),
                    resolvedMcpConfigs: resolved ?? {},
                    pinnedOf: agent.pinnedOf ?? null,
                };
            });
    }

    /**
     * Whether this agent copy may run as you, computed now (the bind re-check). The copy is the package copy named by
     * packageId, else the deployment copy; null when the worker has neither. A name alone never selects a package copy:
     * the only copy of a name may be another owner's private copy, and its blockers would name private servers. A copy of
     * a pinned revision has its own package id, so a session pinned to it is judged by that revision.
     */
    runAsMeAgentEligibility(agent: { name: string; packageId?: string | null; identityId?: string | null }): RunAsMeEligibility | null {
        const defs = this._runAsMeAgentDefs(true);
        let copies = defs.filter((def) => def.name === agent.name);
        // A spawned deployment child may carry namespace:name.
        const sep = agent.name.indexOf(":");
        if (copies.length === 0 && sep > 0) {
            const ns = agent.name.slice(0, sep);
            const name = agent.name.slice(sep + 1);
            copies = defs.filter((def) => def.name === name && def.namespace === ns);
        }
        const copy = agent.packageId
            ? copies.find((def) => def.packageId === agent.packageId)
            : copies.find((def) => !def.packageId);
        return copy ? runAsMeEligibility(copy, this._runAsMeEligibilityOptions(agent.identityId)) : null;
    }

    /** Every named agent copy's eligibility on this worker, as one document. */
    runAsMeEligibilitySnapshot(): RunAsMeEligibilitySnapshot {
        const sdkVersion = String((this._buildRegistrarInfo() as any).sdkVersion ?? "unknown");
        return buildRunAsMeEligibilitySnapshot(this._runAsMeAgentDefs(), this._runAsMeEligibilityOptions(),
            { workerVersion: sdkVersion, computedAt: new Date().toISOString() },
            Object.fromEntries([...identityRegistry().ids()].map((id) => [id, this._runAsMeEligibilityOptions(id)])));
    }

    /** Publish this worker's eligibility snapshot (only with more than one identity registered). Never throws. */
    private async _publishRunAsMeEligibility(): Promise<void> {
        if (identityRegistry().ids().length < 2) return;
        const store = (this._catalog as any)?.runAsMeEligibilityStore?.();
        if (!store) return;
        // A store or snapshot error can carry connection details or credentials: log fixed lines only.
        try {
            await publishIdentityEligibility(store, this.runAsMeEligibilitySnapshot());
        } catch {
            console.warn("[PilotSwarmWorker] owner-bound eligibility was not published");
        }
    }

    /** Write-once identity/build/capability record for the workers row. */
    private _buildRegistrarInfo(): Record<string, unknown> {
        if (this._registrarInfo) return this._registrarInfo;
        let sdkVersion = "unknown";
        try {
            sdkVersion = require("../package.json").version ?? "unknown";
        } catch { /* packed layouts without a reachable package.json */ }
        this._registrarInfo = {
            sdkVersion,
            // This worker runs the owner-bound agent check at bind and spawn (the portal's rollout fence reads it).
            runAsMeAgentCheck: RUN_AS_ME_WORKER_CHECK,
            authz: { adminScope: loadAdminScope(), policyVersion: ADMIN_SCOPE_POLICY_VERSION },
            orchestrationVersions: DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((r) => r.version),
            consumes: [...(this._agentPackagesCacheDir ? ["agent-packages"] : []), "feature-flags"],
            capabilities: {
                blobStore: Boolean(this.blobStore),
                enhancedFacts: Boolean(this.factStore && isEnhancedFactStore(this.factStore)),
                graph: Boolean(this.graphStore),
                [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: this._nonNullToolsSandboxProviderIds(),
            },
            runtime: {
                substrate: process.env.KUBERNETES_SERVICE_HOST ? "kubernetes" : "process",
                hostname: os.hostname(),
                pid: process.pid,
                startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
            },
        };
        return this._registrarInfo;
    }

    /** Glanceable health snapshot — last-known values, never a time series. */
    private _collectWorkerHealth(): Record<string, unknown> {
        const memory = process.memoryUsage();
        const eventLoopDelayP99Ms = this._eventLoopHist
            ? Math.round((this._eventLoopHist.percentile(99) / 1e6) * 100) / 100
            : null;
        this._eventLoopHist?.reset();
        const slotTotal = (raw: string | undefined, fallback: number) => {
            const n = Number.parseInt(raw || "", 10);
            return Number.isFinite(n) && n > 0 ? n : fallback;
        };
        return {
            uptimeS: Math.round(process.uptime()),
            rssBytes: memory.rss,
            heapUsedBytes: memory.heapUsed,
            eventLoopDelayP99Ms,
            activeSessions: this.sessionManager.activeSessionCount,
            orchestrationSlots: { total: slotTotal(process.env.PILOTSWARM_ORCHESTRATION_CONCURRENCY, 2) },
            workerSlots: { total: slotTotal(process.env.PILOTSWARM_WORKER_CONCURRENCY, 2) },
        };
    }

    /**
     * Worker-registry heartbeat (migration 0040): upsert this worker's row —
     * presence, health, per-domain actual state — and receive the effective
     * directive set. Agent-packages convergence stays driven by the refresh
     * flow (its epoch read rides the seeded directive via the shim), so the
     * returned directives are bookkeeping here; unknown or externally-
     * actuated domains are inert by protocol. Never throws.
     */
    private async _reportAgentWorkerState(): Promise<void> {
        if (!this._catalog || this._registryReporting) return;
        this._registryReporting = true;
        try {
            await this._catalog.workerHeartbeat({
                workerNodeId: this._registryWorkerId,
                pool: this._workerPool,
                phase: this._workerPhase,
                owner: this.config.workerOwner ?? null,
                info: this._buildRegistrarInfo(),
                health: this._collectWorkerHealth(),
                state: {
                    "feature-flags": { ...this._featureFlags?.state,
                        nativeCapability: resolveNativeSubagents(this.config.nativeSubagents),
                        // PILOTSWARM_COPILOT_SDK_V2 beats copilot.sdk_v2 on this worker.
                        copilotSdkOverride: parseCopilotSdkVersionEnv() ?? null },
                    "agent-packages": {
                        epoch: this._agentPackagesEpoch,
                        installed: this._agentPackagesInstalled,
                        ...(this._agentPackagesRefreshError ? { lastError: this._agentPackagesRefreshError } : {}),
                    },
                    // The system agents this worker starts, and the session
                    // ids it creates for them. Removing a system session
                    // (restartSystemSession, startReplacement: false) is
                    // refused while a live worker lists its session here.
                    // heartbeatMs tells how long the worker counts as live.
                    "system-agents": {
                        loaded: this._loadedSystemAgents
                            .map((agent) => agent.id)
                            .filter((id): id is string => Boolean(id)),
                        ...this._systemSessionIds(),
                        heartbeatMs: this._configurationPollMs(),
                    },
                },
            });
        } catch (error: any) {
            console.warn(`[PilotSwarmWorker] worker-registry heartbeat failed: ${error?.message ?? error}`);
        } finally {
            this._registryReporting = false;
        }
    }

    private _loadPlugins(): void {
        // Inline deployment servers are reserved before any plugin dir loads, so a package can never take one's name.
        for (const name of Object.keys(this.config.mcpServers ?? {})) this._deploymentMcpNames.add(name);
        // ── Tier 1: SDK system plugins (always loaded) ───────────────
        const sdkPluginsDir = path.resolve(__sdkDir, "..", "plugins");
        const systemDir = path.join(sdkPluginsDir, "system");
        this._loadPluginDir(systemDir, "system");
        // The Workflow authoring skills (workflow-authoring, workflow-reference, workflow-patterns), for every session: the
        // guidance and Agent Smith point to them. workflow-testing only where test mode is on (spec 16).
        this._loadSdkSkillDir(WORKFLOW_SKILLS_DIR, "PilotSwarm Workflow skills");
        if (workflowTestModeFromEnv()) this._loadSdkSkillDir(WORKFLOW_TEST_MODE_SKILLS_DIR, "PilotSwarm Workflow test-mode skills");

        // ── Tier 2: SDK management plugins (opt-out) ─────────────────
        if (!(this.config as any).disableManagementAgents) {
            const mgmtDir = path.join(sdkPluginsDir, "mgmt");
            this._loadPluginDir(mgmtDir, "management");
            // Load the system Workflow asset only when this
            // Worker has a sandbox provider AND management agents are on so a
            // broken asset can never break providerless Workers (the pass
            // handler uses the static descriptor directly).
            if (this._hasNonNullToolsSandboxProvider()) {
                const workflows = (this._loadedSystemWorkflows ??= new Map());
                for (const descriptor of SYSTEM_WORKFLOW_DESCRIPTORS) {
                    workflows.set(descriptor.ref, loadSystemWorkflow(descriptor));
                }
            }
        } else if (this._hasNonNullToolsSandboxProvider() && !this._loggedDisabledMgmtWithProviderError) {
            this._loggedDisabledMgmtWithProviderError = true;
            console.error(
                "[PilotSwarmWorker] ToolsSandbox provider(s) are registered while disableManagementAgents is enabled; "
                + "the Sandbox Manager and ToolsSandbox Cleanup Workflow will not start, so queued sandbox cleanups will not run.",
            );
        }

        // ── Tier 3: SDK bundled default agents (policy opt-in) ───────
        const defaultAgentsDir = path.join(sdkPluginsDir, "default-agents");
        this._loadBundledDefaultAgents(defaultAgentsDir);

        // ── Tier 4: App plugins (from pluginDirs option) ─────────────
        const pluginDirs = this.config.pluginDirs ?? [];
        for (const pluginDir of pluginDirs) {
            const absDir = path.resolve(pluginDir);
            if (!fs.existsSync(absDir)) {
                console.warn(`[PilotSwarmWorker] Plugin dir not found: ${absDir}`);
                continue;
            }
            this._loadPluginDir(absDir, "app");
        }

        this._mergeOptedBundledAgents();

        const source: CapabilitySource = { id: "static:inline", name: "Deployment configuration", source: "static", scope: "shared",
            revision: "", artifacts: [], tools: new Map(), mcpServers: structuredClone(this.config.mcpServers ?? {}) };
        for (const [name] of Object.entries(source.mcpServers)) source.artifacts.push({ kind: "mcp", name, description: "Deployment MCP server" });
        // ── Tier 5: Direct config (inline options override all) ──────
        if (this.config.skillDirectories?.length) {
            for (const skillsDir of this.config.skillDirectories) {
                this._loadedSkillDirs.push(skillsDir);
                for (const skill of loadSkillsSync(skillsDir)) {
                    source.artifacts.push({ kind: "skill", name: skill.name, description: skill.description, body: skill.prompt, tools: skill.toolNames, ...(skill.dir && skill.hasSupportingFiles !== false ? { dir: skill.dir } : {}) });
                    this._loadedSkills.set(skill.name, skill);
                    this._loadedSkillsAll.push(skill);
                }
            }
        }
        if (this.config.customAgents?.length) {
            for (const agent of this.config.customAgents) {
                if (isReservedSystemAgentId((agent as AgentConfig).id) || isReservedSystemAgentName(agent.name)) {
                    console.warn(
                        `[PilotSwarmWorker] Agent "${agent.name}" uses a reserved SDK management system agent id or name; ignoring inline customAgents entry.`,
                    );
                    continue;
                }
                if (!this._meetsAgentRequirement(agent as AgentConfig)) continue;
                const issues = validateAgentDefinition(agent);
                if (issues.length > 0) {
                    throw new Error(`Invalid custom agent "${agent.name}": ${issues.map((issue) => issue.message).join("; ")}`);
                }
                source.artifacts.push({ kind: "agent", name: agent.name, description: agent.description ?? "", body: agent.prompt,
                    tools: agent.tools ?? undefined, skills: (agent as any).skills });
                const descriptor = this._buildLayerDescriptor(agent as any, "app", "inline");
                this._rawLoadedAgents.push({ ...agent, promptLayerKind: "app-agent", layerDescriptor: descriptor } as any);
                this._agentPromptLookup[agent.name] = {
                    prompt: agent.prompt,
                    kind: "app-agent",
                    descriptor,
                };
            }
        }
        if (this.config.mcpServers) {
            // Copies: resolving the catalog strips identityContexts and the other catalog fields in place, and a reload
            // must read the configured values again, not the stripped ones.
            Object.assign(this._loadedMcpServers, structuredClone(this.config.mcpServers));
            // Direct worker-config servers keep their documented every-session
            // semantics (legacy): they join the catalog AND the base map.
            this._directConfigMcpNames = Object.keys(this.config.mcpServers);
            for (const name of this._directConfigMcpNames) this._deploymentMcpNames.add(name);
        }
        source.revision = this._staticCapabilityRevision(source);
        this._capabilitySources.push(source);
        this._appDefaultPrompt = mergePromptSections([
            this._appDefaultPrompt,
            this.config.systemMessage,
        ]) ?? null;
        this._applyDeclaredAgentSkills();
        this._finalizeAgentPromptLookup();
        this._composeSkillsIndex();
        this._resolveAgentMcpServers();
        // IN PLACE: SessionManager holds this exact array as
        // workerDefaults.customAgents — reassigning would strand it on the
        // constructor-time snapshot after an agent-package refresh.
        this._loadedAgents.length = 0;
        // A pinned earlier revision's agent (R18) is not discoverable or spawnable by name: only its exact binding serves it.
        this._loadedAgents.push(...this._rawLoadedAgents.filter((agent) => !(agent as any).pinnedRevision).map((agent) => {
            // Replace the frontmatter's named MCP references with the
            // resolved server map (and drop the inherit flag) so the SDK's
            // CustomAgentConfig.mcpServers receives real server configs.
            const { mcpServers: _refs, inheritDefaultMcpServers: _inherit, ...rest } = agent;
            const mcpKey = (agent as any).packageId
                ? packageAgentKey((agent as any).packageId, agent.name)
                : agent.namespace ? `${agent.namespace}:${agent.name}` : agent.name;
            return {
                ...rest,
                // The agent's OWN prompt (skills already composed in), never
                // the name-keyed lookup: with scope shadowing two copies share
                // the name and the lookup would hand every copy the default's.
                prompt: composeSystemPrompt({
                    frameworkBase: this._frameworkBasePrompt,
                    appDefault: this._appDefaultPrompt,
                    activeAgentPrompt: agent.prompt,
                }) ?? agent.prompt,
                // MCP uses the exact same copy as the authored prompt, even
                // when two static namespaces declare the same agent name.
                ...(this._agentMcpServers[mcpKey]
                    ? { mcpServers: this._agentMcpServers[mcpKey] }
                    : {}),
            };
        }));
        this._allowedAgentNamesLive.length = 0;
        this._allowedAgentNamesLive.push(...this._loadedAgents.map((a) => a.name));

        // ── Log summary ──────────────────────────────────────────────
        const parts: string[] = [];
        if (this._frameworkBasePrompt) parts.push(`framework base prompt`);
        if (this._appDefaultPrompt) parts.push(`app default prompt overlay`);
        if (this._loadedSkillDirs.length > 0) parts.push(`${this._loadedSkillDirs.length} skill dir(s)`);
        if (this._loadedAgents.length > 0) parts.push(`${this._loadedAgents.length} agent(s): ${this._loadedAgents.map(a => a.name).join(", ")}`);
        if (this._loadedSystemAgents.length > 0) parts.push(`${this._loadedSystemAgents.length} system agent(s): ${this._loadedSystemAgents.map(a => a.name).join(", ")}`);
        const mcpCount = Object.keys(this._loadedMcpServers).length;
        if (mcpCount > 0) parts.push(`${mcpCount} MCP server(s): ${Object.keys(this._loadedMcpServers).join(", ")}`);

        if (parts.length > 0) {
            console.log(`[PilotSwarmWorker] Loaded: ${parts.join("; ")}`);
        }
        this._pluginsLoadedOnce = true;
    }

    /**
     * Load agents, skills, MCP config, and session policy from a single plugin directory.
     */
    /**
     * Build a `PromptLayerDescriptor` from an authored agent config.
     *
     * Source of truth is the .agent.md frontmatter (`schemaVersion`, `version`,
     * `name`, `system`). Missing frontmatter falls back to safe defaults
     * (`schemaVersion=1`, `version="0.0.0"`).
     */
    private _buildLayerDescriptor(
        agent: { name: string; namespace?: string; system?: boolean; schemaVersion?: number; version?: string; sourcePath?: string },
        layer: "system" | "management" | "app",
        namespace: string,
    ): import("./prompt-layers.js").PromptLayerDescriptor {
        const isInline = namespace === "inline";
        const isSystemAuthored = !isInline && (layer === "system" || layer === "management" || Boolean(agent.system));
        const layerKind: import("./prompt-layers.js").PromptLayerKind =
            agent.name === "default"
                ? (layer === "system" ? "pilotswarm_base" : "app_base")
                : "agent";
        const schemaVersion = isInline && agent.schemaVersion === undefined
            ? "inline"
            : agent.schemaVersion === undefined
                ? "legacy"
                : buildSchemaIdentifier(agent.schemaVersion);
        const version = isInline && !agent.version
            ? "inline"
            : (agent.version && agent.version.trim()) || "unversioned";
        const ns = namespace || agent.namespace || "unknown";
        return {
            layerKind,
            layerId: `${ns}:${agent.name}`,
            name: agent.name,
            schemaVersion,
            version,
            type: isSystemAuthored ? "system" : "app",
            ...(agent.sourcePath ? { source: agent.sourcePath } : {}),
        };
    }

    /**
     * The trusted canonical id of a server a session may hold: a deployment server's own name, a package server's
     * "pkg:<packageId>/<name>" (from the loaded catalog, else the published capability source that defines it), or null
     * (no row can be declared for it, or its rows failed validation after a catalog change): such a server is offered no
     * methods. `packageId`: the package whose definition the session holds; two packages may export one name, so the name
     * alone does not say which. A pinned revision's servers follow its package's rows.
     */
    mcpCanonicalServerId(name: string, sources?: readonly CapabilitySource[], packageId?: string | null): string | null {
        let id = packageId && !this._deploymentMcpNames.has(name) ? mcpCanonicalServerId(name, this._pinnedPackageOrigin(packageId) ?? packageId)
            : this._mcpCanonicalIds.get(name) ?? null;
        if (id === null && !this._deploymentMcpNames.has(name)) {
            const source = (sources ?? this._getCapabilitySources()).find((candidate) => candidate.source !== "static" && candidate.packageId
                && Object.hasOwn(candidate.mcpServers ?? {}, name));
            id = source?.packageId ? mcpCanonicalServerId(name, source.packageId) : null;
        }
        return id !== null && !this._mcpUnpublishedServers.has(id) ? id : null;
    }

    /** The package a pinned revision belongs to; null for any other package id. */
    private _pinnedPackageOrigin(packageId: string): string | null {
        for (const provenance of this._packageDirOwners.values()) {
            if (provenance.packageId === packageId) return provenance.pinnedOf ?? null;
        }
        return null;
    }

    /** Every loaded server by canonical id: the deployment's, and each active package's own definition. */
    private _mcpCatalogServers(): Array<{ id: string; name: string; cfg: any; deployment: boolean }> {
        const out: Array<{ id: string; name: string; cfg: any; deployment: boolean }> = [];
        for (const [name, cfg] of Object.entries(this._loadedMcpServers)) {
            if (this._deploymentMcpNames.has(name)) out.push({ id: mcpCanonicalServerId(name, null), name, cfg, deployment: true });
        }
        for (const [packageId, servers] of this._agentPackageMcpServersByPackage) {
            if (this._pinnedPackageOrigin(packageId) !== null) continue;
            for (const [name, cfg] of Object.entries(servers)) {
                if (!this._deploymentMcpNames.has(name)) out.push({ id: mcpCanonicalServerId(name, packageId), name, cfg, deployment: false });
            }
        }
        return out;
    }

    /**
     * Publish the MCP policy: the per-method rows with the loaded catalog's transport bindings (canonical id → transport,
     * URL, configured headers, credential target or launch definition), validated together. At startup a failure stops
     * the worker. After a reload or package merge a failure publishes nothing: the last valid rows and bindings keep
     * serving, and each loaded server whose definition differs from them is offered no methods until a later refresh
     * publishes it.
     */
    private _publishMcpPolicy(phase: "startup" | "refresh"): void {
        setMcpPackagesInService([...this._packageDirOwners.values()].filter((p) => p.pinnedOf === undefined).map((p) => p.packageId));
        const catalog: Record<string, McpTransportBinding> = {};
        const failed: string[] = [];
        const servers = this._mcpCatalogServers();
        for (const { id, name, cfg, deployment } of servers) {
            try { catalog[id] = mcpTransportBindingOf(cfg, deployment ? this._mcpCredentialTargets.get(name) : undefined); }
            catch (error) { failed.push(`${id}: ${(error as Error).message}`); }
        }
        // Every catalog server's membership is published with it: a deployment server's identityContexts, a package
        // server's the default identity. Every call checks it again (mcpToolIdentityDecision).
        const defaultId = identityRegistry().defaultIdentity().id;
        const members: Record<string, string[]> = {};
        for (const { id, name, deployment } of servers) {
            if (!catalog[id]) continue;
            members[id] = [...(deployment ? this._mcpIdentityContexts.get(name) ?? [defaultId] : [defaultId])];
        }
        try {
            if (failed.length) throw new Error(`MCP catalog definitions are invalid: ${failed.join(" ")}`);
            publishMcpToolPolicy({ catalog, members });
            this._mcpUnpublishedServers.clear();
        } catch (error) {
            if (phase === "startup") throw error;
            console.error("[PilotSwarmWorker] MCP policy not published after a catalog change; the last valid one keeps serving.");
            this._mcpUnpublishedServers.clear();
            for (const { id } of servers) {
                const binding = catalog[id];
                if (!binding || mcpPublishedBinding(id)?.fingerprint !== mcpTransportBindingFingerprint(binding)) this._mcpUnpublishedServers.add(id);
            }
        }
    }

    /**
     * Resolve each loaded agent's MCP server references against the merged
     * deployment catalog (capability-profiles Phase 1).
     *
     * The catalog is the union of all plugin `.mcp.json` files (plus direct
     * config). Servers tagged `"default": true` form the deployment default
     * MCP set, granted only to agents with `inheritDefaultMcpServers: true`;
     * the tag is stripped from the config objects afterwards so the Copilot
     * CLI never sees it. Named references that miss the catalog are dropped
     * with a warning. Runs after every plugin dir (and direct config) has
     * merged, so the catalog is complete.
     */
    private _resolveAgentMcpServers(): void {
        this._mcpCanonicalIds.clear();
        for (const name of Object.keys(this._loadedMcpServers)) {
            if (this._deploymentMcpNames.has(name)) { this._mcpCanonicalIds.set(name, mcpCanonicalServerId(name, null)); continue; }
            for (const [packageId, servers] of this._agentPackageMcpServersByPackage) {
                if (Object.hasOwn(servers, name)) { this._mcpCanonicalIds.set(name, mcpCanonicalServerId(name, packageId)); break; }
            }
        }
        const defaults: Record<string, any> = {};
        const identityEnabled = runAsMeRegistered();
        const registry = identityRegistry();
        const registryView = { ids: registry.ids(), defaultId: registry.defaultIdentity().id };
        // The relay serves an identity whose provider supplies a credential (it never serves the ambient one).
        const relayable = (id: string) => { const identity = registry.get(id); return Boolean(identity) && identity!.providerKind !== "ambient"; };
        this._mcpAllowedAgents.clear();
        this._mcpIdentityContexts.clear();
        this._mcpCredentialTargets.clear();
        for (const [name, cfg] of Object.entries(this._loadedMcpServers)) {
            if (!this._deploymentMcpNames.has(name)) continue;
            if (!cfg || typeof cfg !== "object") continue;
            // `identityContexts` — the exact registered identities the server serves (it only restricts the per-method rows).
            // The obsolete context schema, an unregistered or malformed name throws: the catalog is refused (mcpServerIdentities).
            const members = mcpServerIdentities(name, cfg, registryView);
            this._mcpIdentityContexts.set(name, members);
            if ("identityContexts" in cfg) delete cfg.identityContexts;
            if ("identityContextsVersion" in cfg) delete cfg.identityContextsVersion;
            // `credentialTarget` — the owner's token target the server reaches through the identity relay.
            const target = identityEnabled ? mcpCredentialTarget(name, cfg, members, relayable) : undefined;
            if (target) this._mcpCredentialTargets.set(name, target);
            if ("credentialTarget" in cfg) delete cfg.credentialTarget;
            // `allowedAgents` — a restricted server. Remember who may use it,
            // then strip the field: it must never reach the Copilot CLI.
            if (Array.isArray(cfg.allowedAgents)) {
                const allowed = new Set<string>(
                    cfg.allowedAgents.map((v: unknown) => String(v ?? "").trim()).filter(Boolean),
                );
                this._mcpAllowedAgents.set(name, allowed);
            }
            if ("allowedAgents" in cfg) delete cfg.allowedAgents;
            // A restricted server never joins the default set: "default": true
            // would hand it to every agent that inherits defaults, which is
            // exactly what the allowlist exists to prevent.
            if (cfg.default === true) {
                if (this._mcpAllowedAgents.has(name)) {
                    console.warn(`[PilotSwarmWorker] MCP server "${name}" is tagged "default": true but restricted by allowedAgents; it is NOT part of the default set.`);
                } else {
                    defaults[name] = cfg;
                }
            }
            if ("default" in cfg) delete cfg.default;
        }
        this._defaultMcpServerNames = Object.keys(defaults);

        // `agent` is the agent whose references are being resolved; null for
        // the base map, which carries no agent identity and therefore never
        // receives a restricted server.
        const resolveRefs = (owner: string, refs: string[] | undefined, into: Record<string, any>, agent: McpAllowlistAgent | null = null) => {
            for (const ref of refs ?? []) {
                if (typeof ref !== "string" || !ref) continue;
                const packageServers = agent?.packageId
                    ? this._agentPackageMcpServersByPackage.get(agent.packageId)
                    : undefined;
                const server = packageServers && Object.hasOwn(packageServers, ref)
                    ? packageServers[ref]
                    : this._deploymentMcpNames.has(ref) ? this._loadedMcpServers[ref] : undefined;
                if (!server) {
                    console.warn(`[PilotSwarmWorker] ${owner}: MCP server "${ref}" is not in the deployment catalog; reference dropped.`);
                    continue;
                }
                const allowed = this._mcpAllowedAgents.get(ref);
                if (allowed && !mcpAllowlistAdmits(allowed, agent)) {
                    console.warn(`[PilotSwarmWorker] ${owner}: MCP server "${ref}" is restricted to ${[...allowed].join(", ")}; reference dropped.`);
                    continue;
                }
                into[ref] = server;
            }
        };

        // Base map — applied to EVERY session: base (default) agents that
        // opted in, plus direct worker-config servers (their documented
        // every-session semantics predate per-agent resolution).
        // IN PLACE: SessionManager holds this exact object as
        // workerDefaults.baseMcpServers — never reassign it.
        for (const key of Object.keys(this._baseMcpServers)) delete this._baseMcpServers[key];
        if (this._baseAgentMcpDecl.inherit) Object.assign(this._baseMcpServers, defaults);
        resolveRefs("Base (default) agent", this._baseAgentMcpDecl.refs, this._baseMcpServers);
        for (const name of this._directConfigMcpNames) {
            if (!this._loadedMcpServers[name]) continue;
            if (this._mcpAllowedAgents.has(name)) {
                console.warn(`[PilotSwarmWorker] Direct worker-config MCP server "${name}" is restricted by allowedAgents and cannot apply to every session; dropped from the base map.`);
                continue;
            }
            this._baseMcpServers[name] = this._loadedMcpServers[name];
        }
        if (this._directConfigMcpNames.length > 0) {
            console.warn(
                `[PilotSwarmWorker] Direct worker-config mcpServers (${this._directConfigMcpNames.join(", ")}) ` +
                `apply to every session (legacy). Prefer per-agent frontmatter declarations or tagging catalog servers "default": true.`,
            );
        }

        // Published agents use package-qualified keys. Static definitions use
        // namespace-qualified keys; the bare alias retains the first static
        // definition, matching the prompt lookup's deployment default. Never
        // let a same-name package or another namespace replace these grants.
        const assignedStaticKeys = new Set<string>();
        for (const agent of [...this._rawLoadedAgents, ...this._loadedSystemAgents]) {
            const resolved: Record<string, any> = {};
            if (agent.inheritDefaultMcpServers === true) {
                Object.assign(resolved, defaults);
            }
            resolveRefs(`Agent "${agent.name}"`, agent.mcpServers, resolved, {
                name: agent.name,
                namespace: agent.namespace ?? null,
                packageId: (agent as any).packageId ?? null,
                packageScope: (agent as any).packageScope ?? null,
            });
            const packageId = (agent as any).packageId;
            const keys = packageId
                ? [packageAgentKey(packageId, agent.name)]
                : [...new Set([agent.name, ...(agent.namespace ? [`${agent.namespace}:${agent.name}`] : [])])];
            for (const key of keys) {
                if (!packageId && assignedStaticKeys.has(key)) continue;
                if (!packageId) assignedStaticKeys.add(key);
                if (Object.keys(resolved).length > 0) {
                    this._agentMcpServers[key] = resolved;
                } else {
                    delete this._agentMcpServers[key];
                }
            }
        }
    }

    /**
     * The package a loaded skill belongs to, or null for a deployment skill.
     * Matched by directory prefix against the installed package dirs.
     */
    private _skillPackageOwner(skill: Skill): {
        scope: "shared" | "user"; owner: { provider: string; subject: string } | null; packageId: string; pinnedOf?: string;
    } | null {
        if (!skill.dir) return null;
        // Resolve the skill dir once; the map keys are already resolved.
        const skillDir = path.resolve(skill.dir);
        for (const [dir, prov] of this._packageDirOwners) {
            if (skillDir === dir || skillDir.startsWith(dir + path.sep)) {
                return { scope: prov.scope, owner: prov.owner, packageId: prov.packageId,
                    ...(prov.pinnedOf !== undefined ? { pinnedOf: prov.pinnedOf } : {}) };
            }
        }
        return null;
    }

    /**
     * Progressive discovery: append a one-line-per-skill index to the
     * framework base prompt so every session knows which skills EXIST and
     * can pull one with `load_skill`. The bodies stay out of context unless
     * an agent declares them in `skills:`. Runs once per plugin load — the
     * base prompt is re-read from disk on every reload, so it never stacks.
     */
    private _composeSkillsIndex(): void {
        // Two catalogs, both held by reference in workerDefaults and refilled
        // in place:
        //
        //   _loadableSkills      deployment + shared-package skills. Every
        //                        session may load these, and they are indexed
        //                        in the framework base prompt below.
        //   _ownerScopedSkills   a user-scope package's skills, keyed by its
        //                        owner. Private: only sessions owned by that
        //                        person may load them, and only their prompt
        //                        lists them. session-manager concatenates the
        //                        right bucket onto the shared list per
        //                        session (`_skillCatalogForSession`) and adds
        //                        the matching index lines
        //                        (`_ownerSkillsIndexSection`).
        this._loadableSkills.length = 0;
        this._ownerScopedSkills.clear();
        const seen = new Map<string, string | null>();
        const ownerSeen = new Map<string, Set<string>>();
        for (const skill of this._loadedSkillsAll) {
            if (!skill?.name) continue;
            const prov = this._skillPackageOwner(skill);
            // A pinned earlier revision's skills belong to its own agents only: never indexed or loadable.
            if (prov?.pinnedOf !== undefined) continue;
            if (prov && prov.scope === "user") {
                // Private to its owner: never in the fleet-wide catalog, but
                // loadable by that person's own sessions. session-manager
                // concatenates this list onto the shared one per session.
                const key = agentOwnerKey(prov.owner);
                if (!key) continue;
                const names = ownerSeen.get(key) ?? new Set<string>();
                if (names.has(skill.name)) continue;
                names.add(skill.name);
                ownerSeen.set(key, names);
                const list = this._ownerScopedSkills.get(key) ?? [];
                list.push(skill);
                this._ownerScopedSkills.set(key, list);
                continue;
            }
            if (seen.has(skill.name)) continue;
            this._loadableSkills.push(skill);
            // The Workflow skills are loadable but not indexed here, in the base every session shares: a session with Workflows on
            // lists them in its own copy of this index (session-manager, withWorkflowSkillsListed), as Base V2 does.
            if (this._unlistedSkillDirs.some(dir => typeof skill.dir === "string" && path.resolve(path.dirname(skill.dir)) === dir)) {
                seen.set(skill.name, null);
                continue;
            }
            seen.set(skill.name, skillsIndexLine(skill));
        }
        const listed = [...seen.entries()].filter((entry): entry is [string, string] => entry[1] !== null);
        if (!this._frameworkBasePrompt || listed.length === 0) return;
        const lines = listed.sort(([a], [b]) => a.localeCompare(b)).map(([, line]) => line);
        this._frameworkBasePrompt += `\n\n${skillsIndexSection(lines)}`;
    }

    private _applyDeclaredAgentSkills(): void {
        // (see _composeSkillsIndex for the discovery half)
        for (const agent of [...this._rawLoadedAgents, ...this._loadedSystemAgents]) {
            if (!agent.skills?.length) continue;
            // Resolved to match _packageDirOwners keys (see _skillPackageOwner).
            const ownDir = (agent as any).packageDir
                ? path.resolve((agent as any).packageDir as string)
                : undefined;
            const ownOwnerKey = agentOwnerKey((agent as any).packageOwner);
            // Workflow package pins (R18): an exact earlier revision's agent composes its own revision's skills, never those
            // of its package's active version; no other agent composes a pinned revision's skills.
            const ownPinnedOf: string | undefined = (agent as any).pinnedOf;
            // Build THIS agent's skill pool. Deployment and shared-package
            // skills are public by construction. A user-scope package's skills
            // are PRIVATE to its owner — the worker holds every tenant's
            // packages, so composing against the flat map let a package agent
            // pull another user's private skill BODY just by declaring its
            // name (accidentally on a name collision, or deliberately). Each
            // agent therefore sees deployment + shared skills + only its OWN
            // package's skills. A declared name that resolves to none becomes a
            // normal "missing skill" warning instead of a silent cross-tenant
            // read.
            const pool: Skill[] = [];
            const ownSkills: Skill[] = [];
            for (const skill of this._loadedSkillsAll) {
                const prov = this._skillPackageOwner(skill);
                const skillDir = skill.dir ? path.resolve(skill.dir) : null;
                const isOwn = Boolean(ownDir && skillDir && skillDir.startsWith(ownDir + path.sep));
                if (isOwn) { ownSkills.push(skill); continue; }
                if (prov?.pinnedOf !== undefined) continue;
                if (ownPinnedOf !== undefined && prov?.packageId === ownPinnedOf) continue;
                if (!prov || prov.scope !== "user") { pool.push(skill); continue; }
                // Foreign user-scope skill: include only if same owner (another
                // copy the same person owns); otherwise exclude.
                if (ownOwnerKey && agentOwnerKey(prov.owner) === ownOwnerKey) pool.push(skill);
            }
            // V2 may automatically compose only deployment skills and the
            // selected agent's own package skills. Shared skills from other
            // publishers remain discoverable but cannot enter a static or
            // unrelated agent's prompt through a declared name collision.
            const deploymentSkills = pool.filter(skill => !this._skillPackageOwner(skill));
            const v2Skills = [...deploymentSkills, ...ownSkills];
            const v1Skills = [...pool, ...ownSkills];
            (agent as any).baseV2Prompt = composeDeclaredSkillsPrompt(
                agent.prompt, agent.skills, v2Skills, { includeSkillDir: true },
            ).prompt;
            (agent as any).baseV2PromptWithoutSkillDirs = composeDeclaredSkillsPrompt(
                agent.prompt, agent.skills, v2Skills,
            ).prompt;
            // V1 retains its existing declared-skill composition.
            // Own-package skills go last so they win a name collision.
            const composed = composeDeclaredSkillsPrompt(
                agent.prompt, agent.skills, v1Skills, { includeSkillDir: true },
            );
            (agent as any).promptWithoutSkillDirs = composeDeclaredSkillsPrompt(
                agent.prompt, agent.skills, v1Skills,
            ).prompt;
            // Compose onto the agent itself: each copy of a shadowed name
            // keeps its own composed prompt instead of fighting over one
            // name-keyed lookup entry.
            agent.prompt = composed.prompt;
            for (const missing of composed.missing) {
                console.warn(`[PilotSwarmWorker] Agent ${agent.name} declares missing skill ${JSON.stringify(missing)}; available skill directories did not provide it.`);
            }
        }
    }

    /**
     * Rebuild the by-name agent lookup after everything is loaded and skills
     * are composed.
     *
     * With agent-package scope shadowing one NAME can be served by several
     * enabled packages at once. The incremental per-dir writes above are
     * last-wins — load order decided which copy every session got, and one
     * user's private copy could silently replace the shared prompt for the
     * whole fleet. This pass makes the bare entry deterministic (deployment
     * code beats shared package beats user package) and records every copy so
     * session resolution can pick per session owner
     * (`pickAgentCopyForOwner` in session-manager).
     */
    private _finalizeAgentPromptLookup(): void {
        const byName = new Map<string, any[]>();
        for (const agent of [...this._rawLoadedAgents, ...this._loadedSystemAgents]) {
            const list = byName.get(agent.name) ?? [];
            list.push(agent);
            byName.set(agent.name, list);
        }
        // A pinned earlier revision (workflow package pins, R18) is never the default copy: only its exact binding selects it.
        const rank = (agent: any) => agent.pinnedRevision ? 3 : agent.packageId == null ? 0 : (agent.packageScope !== "user" ? 1 : 2);
        for (const [name, agents] of byName) {
            const winner = [...agents].sort((a, b) => rank(a) - rank(b))[0];
            const copyOf = (agent: any): AgentCopyEntry => ({
                prompt: agent.prompt,
                ...(agent.baseV2Prompt ? { baseV2Prompt: agent.baseV2Prompt } : {}),
                ...(agent.promptWithoutSkillDirs && agent.promptWithoutSkillDirs !== agent.prompt
                    ? { promptWithoutSkillDirs: agent.promptWithoutSkillDirs } : {}),
                ...(agent.baseV2PromptWithoutSkillDirs && agent.baseV2PromptWithoutSkillDirs !== agent.baseV2Prompt
                    ? { baseV2PromptWithoutSkillDirs: agent.baseV2PromptWithoutSkillDirs } : {}),
                toolNames: [...(agent.tools ?? [])],
                ...(agent.initialRequiredTool ? { initialRequiredTool: agent.initialRequiredTool } : {}),
                ...(Array.isArray(agent.workflows) && agent.workflows.length > 0 ? { workflows: [...agent.workflows] } : {}),
                nativeTaskTools: agent.nativeTaskTools,
                ...(Array.isArray(agent.toolCeiling) ? { toolCeiling: [...agent.toolCeiling] } : {}),
                ...(agent.rootOnly === true ? { rootOnly: true } : {}),
                kind: agent.promptLayerKind ?? "app-agent",
                descriptor: agent.layerDescriptor,
                namespace: agent.namespace ?? null,
                ...(agent.packageId ? {
                    packageId: agent.packageId,
                    packageScope: agent.packageScope ?? "shared",
                    packageOwner: agent.packageOwner ?? null,
                } : {}),
                ...(agent.pinnedRevision ? { pinnedRevision: agent.pinnedRevision } : {}),
            });
            this._agentPromptLookup[name] = {
                ...copyOf(winner),
                ...(agents.length > 1 || winner.pinnedRevision ? { copies: agents.map(copyOf) } : {}),
            };
            // Persisted static bindings use this exact namespace key. The
            // alias carries the composed prompt, declarations and descriptor
            // of that copy, never the bare-name winner from another namespace.
            const assignedAliases = new Set<string>();
            for (const agent of agents) {
                if (agent.packageId || !agent.namespace) continue;
                const key = `${agent.namespace}:${agent.name}`;
                if (assignedAliases.has(key)) continue;
                assignedAliases.add(key);
                this._agentPromptLookup[key] = copyOf(agent);
            }
            if (agents.filter((agent: any) => !agent.pinnedRevision).length > 1) {
                console.warn(
                    `[PilotSwarmWorker] agent name "${name}" is served by ${agents.length} loaded copies `
                    + `(${agents.map((a: any) => a.packageId ? `${a.packageScope ?? "shared"} package` : "deployment").join(", ")}); `
                    + `sessions resolve their owner's copy, default is the ${winner.packageId ? `${winner.packageScope ?? "shared"} package` : "deployment"} copy`,
                );
            }
        }
    }

    private _loadBundledDefaultAgents(absDir: string): void {
        if (!fs.existsSync(absDir)) return;
        const agentsDir = path.join(absDir, "agents");
        if (!fs.existsSync(agentsDir)) return;

        for (const agent of loadAgentFiles(agentsDir)) {
            if (agent.name === "default" || agent.system) {
                console.warn(`[PilotSwarmWorker] Ignoring bundled default agent ${agent.name}: optional bundled agents must be user-creatable named agents.`);
                continue;
            }
            if (isReservedSystemAgentId(agent.id) || isReservedSystemAgentName(agent.name)) {
                console.warn(`[PilotSwarmWorker] Ignoring bundled default agent ${agent.name}: id or name is reserved for the SDK management tier.`);
                continue;
            }
            if (!this._meetsAgentRequirement(agent)) continue;
            agent.namespace = "pilotswarm";
            agent.promptLayerKind = "app-agent";
            const key = normalizeAgentIdentity(agent.name);
            if (!key) continue;
            this._availableBundledAgents.set(key, agent);
        }
    }

    private _mergeOptedBundledAgents(): void {
        const requested = this._sessionPolicy?.creation?.bundledAgents ?? [];
        const appAgentKeys = new Set([
            ...this._rawLoadedAgents.map((agent) => normalizeAgentIdentity(agent.name)),
            ...(this.config.customAgents ?? []).map((agent) => normalizeAgentIdentity(agent.name)),
        ]);
        if (requested.length === 0) {
            const defaultAgent = this._sessionPolicy?.creation?.defaultAgent;
            const defaultKey = normalizeAgentIdentity(defaultAgent);
            if (defaultKey && this._availableBundledAgents.has(defaultKey) && !appAgentKeys.has(defaultKey)) {
                throw new Error(`[PilotSwarmWorker] session-policy.json creation.defaultAgent=${JSON.stringify(defaultAgent)} references a bundled default agent but creation.bundledAgents does not opt it in.`);
            }
            return;
        }

        const requestedKeys = new Set<string>();
        for (const name of requested) {
            const key = normalizeAgentIdentity(name);
            if (!key || !this._availableBundledAgents.has(key)) {
                throw new Error(`[PilotSwarmWorker] session-policy.json creation.bundledAgents contains unknown bundled agent ${JSON.stringify(name)}.`);
            }
            requestedKeys.add(key);
        }

        const defaultAgent = this._sessionPolicy?.creation?.defaultAgent;
        const defaultKey = normalizeAgentIdentity(defaultAgent);
        if (defaultKey && this._availableBundledAgents.has(defaultKey) && !requestedKeys.has(defaultKey) && !appAgentKeys.has(defaultKey)) {
            throw new Error(`[PilotSwarmWorker] session-policy.json creation.defaultAgent=${JSON.stringify(defaultAgent)} references a bundled default agent but creation.bundledAgents does not opt it in.`);
        }

        for (const key of requestedKeys) {
            if (appAgentKeys.has(key)) continue;
            const agent = this._availableBundledAgents.get(key)!;
            const descriptor = this._buildLayerDescriptor(agent, "app", agent.namespace || "pilotswarm");
            (agent as any).layerDescriptor = descriptor;
            this._agentPromptLookup[agent.name] = {
                prompt: agent.prompt,
                kind: "app-agent",
                descriptor,
            };
            this._rawLoadedAgents.push(agent);
            this._capabilitySources.push({ id: `static:bundled:${agent.name}`, name: "PilotSwarm bundled workflows", source: "static", scope: "shared",
                revision: capabilityHash(agent), tools: new Map(), mcpServers: {}, artifacts: [{ kind: "agent", name: agent.name,
                    description: agent.description ?? "", body: agent.prompt, tools: agent.tools ?? undefined, skills: agent.skills,
                    mcpServers: agent.mcpServers, initialPrompt: agent.initialPrompt }] });
            appAgentKeys.add(key);
        }
    }

    /**
     * Load agents, skills, MCP config, and session policy from a single plugin directory.
     */
    /** An SDK-bundled skill directory (its skills, nothing else), loaded as the system tier's skills are. */
    private _loadSdkSkillDir(skillsDir: string, sourceName: string): void {
        if (!fs.existsSync(skillsDir)) return;
        this._loadedSkillDirs.push(skillsDir);
        if (!this._unlistedSkillDirs.includes(path.resolve(skillsDir))) this._unlistedSkillDirs.push(path.resolve(skillsDir));
        // A Base V2 session's load_skill, skills index and search_capabilities read only capability sources, so an
        // SDK skill directory is one too, like a plugin directory's skills.
        // Not listed in the skills index: the Workflow guidance names them where Workflows are on in a session.
        const source: CapabilitySource = { id: `static:${capabilityHash(skillsDir).slice(0, 20)}`, name: sourceName,
            source: "static", scope: "shared", revision: "", artifacts: [], tools: new Map(), mcpServers: {}, unlisted: true };
        for (const skill of loadSkillsSync(skillsDir)) {
            source.artifacts.push({ kind: "skill", name: skill.name, description: skill.description, body: skill.prompt, tools: skill.toolNames, ...(skill.dir && skill.hasSupportingFiles !== false ? { dir: skill.dir } : {}) });
            this._loadedSkills.set(skill.name, skill);
            this._loadedSkillsAll.push(skill);
        }
        source.revision = this._staticCapabilityRevision(source);
        this._capabilitySources.push(source);
    }

    /** Content-only revision for static capability sources (excludes worker-local skill dir paths). */
    private _staticCapabilityRevision(source: CapabilitySource): string {
        return capabilityHash({
            artifacts: source.artifacts.map(({ dir: _dir, ...artifact }) => artifact),
            mcp: source.mcpServers,
        });
    }

    private _loadPluginDir(absDir: string, layer: "system" | "management" | "app"): void {
        if (!fs.existsSync(absDir)) return;

        // Determine namespace from plugin.json name or directory basename
        let namespace = path.basename(absDir);
        const pluginJsonPath = path.join(absDir, "plugin.json");
        if (fs.existsSync(pluginJsonPath)) {
            try {
                const pluginJson = JSON.parse(fs.readFileSync(pluginJsonPath, "utf-8"));
                if (pluginJson.name) namespace = pluginJson.name;
            } catch {}
        }

        const provenance = this._packageDirOwners.get(absDir);
        // Workflow package pins (R18): an exact earlier revision installed for the sessions bound to it. It adds
        // nothing to the worker's shared state (no skill directory or flat skill, no catalog MCP server, no capability
        // source, no session policy, no base or system agent); its named agents serve only those sessions.
        const pinnedRevision = provenance?.pinnedOf !== undefined ? provenance.revision : null;
        const source: CapabilitySource = { id: provenance?.packageId ?? `static:${capabilityHash(absDir).slice(0, 20)}`,
            name: namespace, source: provenance ? "published" : "static", revision: provenance?.revision ?? "",
            scope: provenance?.scope ?? "shared", owner: provenance?.owner, packageId: provenance?.packageId,
            artifacts: [], tools: new Map(), mcpServers: {} };
        // Skills
        const skillsDir = path.join(absDir, "skills");
        if (fs.existsSync(skillsDir)) {
            if (!pinnedRevision) this._loadedSkillDirs.push(skillsDir);
            for (const skill of loadSkillsSync(skillsDir)) {
                source.artifacts.push({ kind: "skill", name: skill.name, description: skill.description, body: skill.prompt, tools: skill.toolNames, ...(skill.dir && skill.hasSupportingFiles !== false ? { dir: skill.dir } : {}) });
                if (!pinnedRevision) this._loadedSkills.set(skill.name, skill);
                // Keep every copy with provenance: same-named skills from two
                // package copies must not collapse before per-agent compose.
                this._loadedSkillsAll.push(skill);
            }
        }

        // Agents — tag each with namespace
        const agentsDir = path.join(absDir, "agents");
        if (fs.existsSync(agentsDir)) {
            const agents = loadAgentFiles(agentsDir);
            for (const agent of agents) {
                if (pinnedRevision && (agent.name === "default" || agent.system)) continue;
                if (layer !== "management" && (isReservedSystemAgentId(agent.id) || isReservedSystemAgentName(agent.name))) {
                    console.warn(
                        `[PilotSwarmWorker] Agent "${agent.name}"${agent.id ? ` (id="${agent.id}")` : ""} is reserved for the SDK management tier; ignoring definition from ${absDir}.`,
                    );
                    continue;
                }
                if (!this._meetsAgentRequirement(agent)) continue;
                agent.namespace = namespace;
                if (agent.name !== "default" && !agent.system) source.artifacts.push({ kind: "agent", name: agent.name,
                    description: agent.description ?? "", body: agent.prompt, skills: agent.skills, tools: agent.tools ?? undefined,
                    mcpServers: agent.mcpServers, initialPrompt: agent.initialPrompt });
                const descriptor = this._buildLayerDescriptor(agent, layer, namespace);
                if (agent.name === "default") {
                    if (layer === "system") {
                        this._frameworkBasePrompt = agent.prompt;
                        // IN PLACE: SessionManager captured this exact array at
                        // construction (workerDefaults.frameworkBaseToolNames);
                        // reassigning would strand it EMPTY after the reset in
                        // an agent-package refresh — every cold session would
                        // lose the entire framework base tool set.
                        this._frameworkBaseToolNames.length = 0;
                        this._frameworkBaseToolNames.push(...(agent.tools ?? []));
                        this._frameworkBaseDescriptor = descriptor;
                    } else if (layer === "app") {
                        this._appDefaultPrompt = agent.prompt;
                        // IN PLACE — same contract as the framework array above.
                        this._appDefaultToolNames.length = 0;
                        this._appDefaultToolNames.push(...(agent.tools ?? []));
                        this._appDefaultDescriptor = descriptor;
                    }
                    // Base (default) agents may opt sessions into MCP: their
                    // declarations resolve into the base map applied to
                    // every session (the pilotswarm base agent declares
                    // none, so this is inert unless an app opts in).
                    if (agent.mcpServers?.length) {
                        this._baseAgentMcpDecl.refs.push(...agent.mcpServers);
                    }
                    if (agent.inheritDefaultMcpServers === true) {
                        this._baseAgentMcpDecl.inherit = true;
                    }
                } else if (agent.system) {
                    agent.promptLayerKind = layer === "management" ? "pilotswarm-system-agent" : "app-system-agent";
                    (agent as any).layerDescriptor = descriptor;
                    this._agentPromptLookup[agent.name] = {
                        prompt: agent.prompt,
                        kind: agent.promptLayerKind,
                        descriptor,
                    };
                    this._loadedSystemAgents.push(agent);
                } else {
                    agent.promptLayerKind = "app-agent";
                    (agent as any).layerDescriptor = descriptor;
                    if (!pinnedRevision) this._agentPromptLookup[agent.name] = {
                        prompt: agent.prompt,
                        kind: "app-agent",
                        descriptor,
                    };
                    // Stamp package provenance so agent resolution can tell a
                    // deployment-wide agent from one that belongs to a single
                    // user. Absent for plain plugin dirs, which are part of
                    // the deployment and public to it by construction.
                    const provenance = this._packageDirOwners.get(absDir);
                    if (provenance) {
                        (agent as any).packageId = provenance.packageId;
                        (agent as any).packageDir = absDir;
                    }
                    if (pinnedRevision) {
                        (agent as any).pinnedRevision = pinnedRevision;
                        (agent as any).pinnedOf = provenance!.pinnedOf;
                    }
                    if (provenance && provenance.scope === "user" && provenance.owner) {
                        (agent as any).packageScope = "user";
                        (agent as any).packageOwner = provenance.owner;
                    } else if (provenance) {
                        (agent as any).packageScope = "shared";
                    }
                    this._rawLoadedAgents.push(agent);
                }
            }
        }

        // MCP — merge into the deployment catalog. The catalog is FLAT, so a
        // PACKAGE dir may not redefine any name the deployment defined (that
        // would swap the server every agent in the fleet talks to, restricted
        // or not), and may not restrict entries itself — `allowedAgents` is a
        // deployment-catalog field. Deployment dirs load before package dirs,
        // so every deployment name is known when a package tries to shadow it.
        const mcpConfig = loadMcpConfig(absDir);
        const mcpPackageProvenance = this._packageDirOwners.get(absDir);
        for (const [name, cfg] of Object.entries(mcpConfig)) {
            if (mcpPackageProvenance) {
                if (this._deploymentMcpNames.has(name)) {
                    console.warn(`[PilotSwarmWorker] Package MCP server "${name}" cannot override a deployment catalog entry; definition dropped.`);
                    continue;
                }
                if (cfg && typeof cfg === "object" && "allowedAgents" in cfg) {
                    console.warn(`[PilotSwarmWorker] Package MCP server "${name}": "allowedAgents" is a deployment-catalog field; ignored.`);
                    delete (cfg as any).allowedAgents;
                }
                if (cfg && typeof cfg === "object" && "default" in cfg) {
                    console.warn(`[PilotSwarmWorker] Package MCP server "${name}": "default" is a deployment-catalog field; ignored.`);
                    delete (cfg as any).default;
                }
                if (runAsMeRegistered() && cfg && typeof cfg === "object"
                    && ("identityContexts" in cfg || "identityContextsVersion" in cfg || "credentialTarget" in cfg)) {
                    const field = "identityContexts" in cfg ? "identityContexts" : "identityContextsVersion" in cfg ? "identityContextsVersion" : "credentialTarget";
                    console.warn(`[PilotSwarmWorker] Package MCP server "${name}": "${field}" is a deployment-catalog field; definition dropped.`);
                    continue;
                }
            } else {
                this._deploymentMcpNames.add(name);
            }
            source.mcpServers[name] = structuredClone(cfg);
            // A package server never carries membership. A deployment server keeps it for _resolveAgentMcpServers, which
            // checks it in every profile and strips it before the CLI.
            if (mcpPackageProvenance && cfg && typeof cfg === "object") {
                delete (cfg as any).identityContexts;
                delete (cfg as any).identityContextsVersion;
                delete (cfg as any).credentialTarget;
            }
            delete source.mcpServers[name].identityContexts;
            delete source.mcpServers[name].identityContextsVersion;
            delete source.mcpServers[name].credentialTarget;
            source.artifacts.push({ kind: "mcp", name, description: `MCP server exported by ${namespace}` });
            if (!pinnedRevision) this._loadedMcpServers[name] = cfg;
        }
        if (mcpPackageProvenance && Object.keys(source.mcpServers).length > 0) {
            this._agentPackageMcpServersByPackage.set(mcpPackageProvenance.packageId, source.mcpServers);
        }

        if (!source.revision) source.revision = this._staticCapabilityRevision(source);
        if (!pinnedRevision) this._capabilitySources.push(source);
        else this._pinnedCapabilitySources.set(source.id, source);

        // Session policy — last one wins
        const policyPath = path.join(absDir, "session-policy.json");
        if (!pinnedRevision && fs.existsSync(policyPath)) {
            try {
                this._sessionPolicy = JSON.parse(fs.readFileSync(policyPath, "utf-8"));
            } catch (err: any) {
                console.warn(`[PilotSwarmWorker] Failed to parse session-policy.json: ${err.message}`);
            }
        }
    }

    /**
     * Auto-start system agents defined in plugins.
     *
     * Each system agent has a deterministic session UUID derived from its `id` slug.
     * Multiple workers calling this concurrently is safe — CMS upsert and
     * duroxide startOrchestrationVersioned are both idempotent.
     *
     * All system agents, including permanent children such as sweeper/resource
     * manager/facts manager, are bootstrapped directly by the worker. They are
     * not LLM-spawned via spawn_agent(agent_name=...).
     */
    private async _startSystemAgents(): Promise<void> {
        if (!this._catalog) return; // No CMS = no system agents
        if (this._loadedSystemAgents.length === 0) return;

        const duroxideClient = new Client(this._provider);
        const providerStore = this._catalog.providers;
        if (!providerStore || !this._modelProviderTypes) {
            console.warn("[PilotSwarmWorker] system agents blocked: provider routing is unavailable");
            return;
        }
        const [defaults, overrides, credentials] = await Promise.all([
            providerStore.getDefaults(null),
            providerStore.listSystemAgentModels(),
            providerStore.allCredentials(),
        ]);
        const fallback = firstRuntimeModel(
            this._modelProviderTypes,
            credentials,
            (provider) => provider.class === "shared" || provider.systemUseEnabled === true,
        );
        const systemDefault = defaults.system.provider ? defaults.system : fallback;
        if (!systemDefault?.model) {
            console.warn("[PilotSwarmWorker] system agents blocked: no system-eligible model provider is configured");
            return;
        }

        const eligibleSystemAgents = this._loadedSystemAgents.filter((agent) => this._meetsAgentRequirement(agent));
        if (eligibleSystemAgents.length === 0) return;

        const overrideByAgent = new Map(overrides.map((override) => [override.agentId, override]));
        for (const plan of resolveSystemAgentSessionPlans(eligibleSystemAgents)) {
            if (!this._providerReconciliationEnabled) return;
            const override = overrideByAgent.get(plan.agent.id);
            const route = override ?? systemDefault;
            if (!route.model || !this._modelProviders?.hasModel(route.model)) {
                console.warn(`[PilotSwarmWorker] system agent ${plan.agent.id} blocked: configured model ${route.model ?? "(none)"} is unavailable`);
                continue;
            }
            await startSystemAgents({
                catalog: this._catalog,
                duroxideClient,
                agents: eligibleSystemAgents,
                agentId: plan.agent.id,
                defaultModel: route.model,
                ...(route.reasoning ? { defaultReasoningEffort: route.reasoning as any } : {}),
                ...(route.context ? { defaultContextTier: route.context as any } : {}),
                modelResolutionSource: override
                    ? "agent_override"
                    : defaults.system.provider ? "system_default" : "first_available",
                blobEnabled: this.blobEnabled,
                dehydrateThreshold: this.config.waitThreshold,
                // A system session row can outlive its orchestration (a
                // restart, a pending recovery); advance its ledger base so
                // the fresh lifetime's settles land on new keys instead of
                // silently colliding with the old lifetime's rows.
                prepareRetainedSessionLedger: async (sid: string) => { await providerStore.bumpLedgerBase(sid); },
                log: (message) => console.error(message),
                warn: (message) => console.warn(message),
            });
        }
    }

    private async _createProvider(storage: StorageConfig): Promise<any> {
        const store = this.config.store;
        if (store === "sqlite::memory:") return SqliteProvider.inMemory();
        if (store.startsWith("sqlite://")) return SqliteProvider.open(store);
        if (storage.duroxide.url.startsWith("postgres://") || storage.duroxide.url.startsWith("postgresql://")) {
            return getDuroxideStorageProvider(storage.duroxide.provider).createDuroxideProvider(storage.duroxide);
        }
        throw new Error(`Unsupported duroxide store URL: ${storage.duroxide.url}`);
    }
}
