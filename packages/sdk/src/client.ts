import { isWorkflowTestBench } from "./workflow/test-bench.js";
import { startToolsSandboxProviders } from "./extension-storage-pg.js";
import {
    RESPONSE_LATEST_KEY,
    sanitizePromptAttachmentRefs,
    systemSessionProtectedError,
} from "./types.js";
import { DURABLE_SESSION_ORCHESTRATION_NAME, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "./orchestration-registry.js";
// From the leaf module, not the registry's re-export: the registry sits on an import cycle
// (registry -> orchestration_1_0_82 -> session-proxy -> client -> registry).
import {
    DURABLE_SESSION_LATEST_VERSION,
    extractSessionOrchestrationVersion,
    isRetiredSessionOrchestrationVersion,
    retiredSessionOrchestrationError,
} from "./orchestration-version.js";
import {
    buildSignalEnvelope,
    createSignalError,
    isSignalSupportedOrchestrationVersion,
    type RaiseSignalOptions,
    type RaiseSignalReceipt,
} from "./session-signals.js";
import type {
    PilotSwarmClientOptions,
    ManagedSessionConfig,
    SerializableSessionConfig,
    PilotSwarmSessionStatus,
    PilotSwarmSessionInfo,
    OrchestrationInput,
    UserInputHandler,
    CommandMessage,
    CommandResponse,
    SessionResponsePayload,
    SessionOwnerInfo,
    PromptAttachmentRef,
    SessionWorkspace,
} from "./types.js";
import { MANAGED_HOME_SUBFOLDER_MESSAGE, findHomeSubFolder, validateManagedWorkspaceExtraNames, validateWorkspaceText, workspaceFolderRefs } from "./workspace-check.js";
import { namesNoDefaultFolder, resolveWorkspaceDefaults, sandboxDefaultsRecord, workspaceDefaultsTarget } from "./workspace.js";
import { lookupManagedHomeFolder, refuseUnusableSandboxFolders, type ManagedHomeLookup } from "./tools-sandbox-workspace.js";
import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    applyToolsSandboxFlag,
    refuseGoneToolsSandboxDefault,
    buildToolsSandboxProfileSnapshot,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    validateToolsSandboxSelection,
    type ToolsSandboxSelection,
} from "./tools-sandbox.js";
import { ToolsSandboxProviderRegistry } from "./null-tools-sandbox.js";
import { ToolsSandboxDefaultNotPrepared, savedFolders, tryCanonicalToolsSandboxOwnerId, type PreparedToolsSandboxDefault, type ResolvedToolsSandboxProfileRef } from "./cms.js";
import type { SessionCatalog, SessionEvent, SessionVisibility, SessionRow } from "./cms.js";
import type { MessageSender } from "./message-sender.js";
import { normalizeMessageSender } from "./message-sender.js";
import { assertWorkflowHumanInputAllowed } from "./workflow/input-policy.js";
import { assertGuardedSessionEventAllowed, enqueueGuardedSessionEvent } from "./workflow/system-workflow-policy.js";
import type { FactStore } from "./facts-store.js";
import { resolveStorageConfig } from "./storage-config.js";
import { getDuroxideStorageProvider, getRuntimeStorageProvider } from "./storage-providers.js";
import {
    resolvePendingQuestion, resolveStaleRunningRowRecovery, deriveStatusFromCmsAndRuntime, shouldRecordWorkflowControllerFailed, shouldSyncCompletedStatus, shouldSyncFailedStatus,
    isEndedOrchestration,
} from "./session-status.js";
import { assertUnambiguousProvider, isWebOptions, type PilotSwarmWebOptions } from "./web/api-connection.js";
import { WebPilotSwarmClient } from "./web/web-client.js";
import { loadModelProviderTypes, type ModelProviderRegistry } from "./model-providers.js";
import { resolveClusterDecisionCapability, resolveRuntimeDecisionProviderBinding, resolveRuntimeModelSelection,
    type ClusterDecisionCapability, type RuntimeDecisionProviderBinding, type RuntimeModelSelection } from "./provider-catalog.js";
import { identityParentMissing, identityParentUnavailable, parentReadWithin, IDENTITY_LOOKUP_UNAVAILABLE, IDENTITY_SESSION_DENIED, IDENTITY_SESSIONS_DISABLED, IdentitySessionError, ownerBoundSandboxRefusal, WORKFLOW_STEP_PARENT, checkSessionInteraction, assertWorkflowStepRow, authorizeWorkflowStepParent, type WorkflowStepParent, identitySessionsDisabledReason, type IdentityAccess, type SessionIdentityMode, legacyIdentityPins, resolveSessionIdentityId, rowCompatIdentityMode, storedIdentityBinding, SESSION_IDENTITY_ROW, assertSignalTarget } from "./identity-sessions.js";
import { isTransientCmsError } from "./cms-retry.js";
import { admitIdentityRoot, IDENTITY_BIND_CHECK_UNAVAILABLE, IDENTITY_BINDING_REQUIRED, IDENTITY_NOT_BINDABLE, identityBindError, identityRegistry, rootIdentityBinding, systemRootBinding, rootBindRecord, type IdentityBindContext, type RootBindRecord } from "./identity-registry.js";
import { readCreateSelector } from "./identity-selector.js";
import { WORKFLOWS_NOT_AS_YOU } from "./user-session-settings.js";
import { registeredIdentityFeatures } from "./identity-features.js";
import type { ProviderCredential, ProviderStore } from "./provider-store.js";

// duroxide is CommonJS — use createRequire for ESM compatibility
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { SqliteProvider, Client } = require("duroxide");

const WAIT_POLL_SLICE_MS = 10_000;
const MAX_SESSION_LINEAGE_HOPS = 128;
const SYNC_TURN_CURSORS_RETRY_DELAYS_MS = [50, 150] as const;

function createAbortError(message: string, reason?: unknown): Error {
    if (reason instanceof Error) return reason;
    const error = new Error(typeof reason === "string" && reason ? reason : message);
    error.name = "AbortError";
    return error;
}

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
    if (signal?.aborted) {
        throw createAbortError(message, signal.reason);
    }
}

function sleepWithAbort(ms: number, signal: AbortSignal | undefined, message: string): Promise<void> {
    throwIfAborted(signal, message);
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(message, signal?.reason));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** A workflow session runs a workflow graph; it has no conversation to send to. */
/** A system root's exact name and pin (systemRootBinding), or IDENTITY_BINDING_REQUIRED before any write. */
function requireSystemRootBinding(): { identityId: string; identityPin: string } {
    const binding = systemRootBinding();
    if (!binding) throw identityBindError(IDENTITY_BINDING_REQUIRED);
    return { identityId: binding.identityId, identityPin: binding.identityPin };
}

function workflowNotConversationalError(sessionId: string): Error {
    return Object.assign(
        new Error(`Session ${sessionId.slice(0, 8)} is a workflow session; it runs a workflow graph and does not accept prompts.`),
        { code: "WORKFLOW_SESSION_NOT_CONVERSATIONAL", status: 409 },
    );
}

/**
 * PilotSwarmClient — pure client-side session handle.
 *
 * Talks to duroxide only through the Client API (startOrchestration,
 * enqueueEvent, waitForStatusChange, getStatus). Does NOT own
 * SessionManager, Runtime, or CopilotSession.
 *
 * Creates its own duroxide Client and CMS catalog from the store URL.
 * Completely independent of PilotSwarmWorker.
 */
/**
 * Project a full (in-memory) session config down to the serializable shape
 * the durable orchestration input carries.
 *
 * ONE function on purpose: this exact projection is (a) persisted to the
 * catalog row at create (migration 0072 `creation_config`) and (b) built at
 * orchestration start. Before 0072 the start-side copy was the only one, fed
 * from an in-memory map — and when the first message landed on a different
 * API-server process than the create, the map missed and the orchestration
 * started from an empty config: no agent binding, no system message, no tool
 * names. Persisting the SAME projection at create is what makes the start
 * reproducible from durable state on any process.
 *
 * reasoningEffort was historically omitted from the start-side copy, which
 * silently dropped the user's creation-time effort on the worker side —
 * this seam has eaten fields before, which is why it is now one function.
 *
 * @internal exported for tests
 */
export function projectSerializableSessionConfig(
    fullConfig: ManagedSessionConfig | undefined,
    fallbackWaitThreshold: number | undefined,
): SerializableSessionConfig {
    // toolNames: merge explicit names with names extracted from Tool objects
    // (functions cannot ride durable state; their names can).
    const explicitNames: string[] = fullConfig?.toolNames ?? [];
    const objectNames: string[] = (fullConfig?.tools ?? [])
        .map((t: any) => typeof t === "string" ? t : t?.name)
        .filter((n: string) => n && n !== "wait" && n !== "ask_user");
    const allNames = [...new Set([...explicitNames, ...objectNames])];
    return {
        model: fullConfig?.model,
        reasoningEffort: fullConfig?.reasoningEffort,
        contextTier: fullConfig?.contextTier,
        systemMessage: fullConfig?.systemMessage,
        workingDirectory: fullConfig?.workingDirectory,
        waitThreshold: fullConfig?.waitThreshold ?? fallbackWaitThreshold,
        boundAgentName: fullConfig?.boundAgentName,
        boundAgentPackageId: fullConfig?.boundAgentPackageId,
        boundAgentSource: fullConfig?.boundAgentSource,
        ...(fullConfig?.namedAgentToolAdditions !== undefined
            ? { namedAgentToolAdditions: fullConfig.namedAgentToolAdditions } : {}),
        detachedPackageToolPolicy: fullConfig?.detachedPackageToolPolicy,
        promptLayering: fullConfig?.promptLayering,
        childContract: fullConfig?.childContract,
        toolNames: allNames.length ? allNames : undefined,
        ...(fullConfig?.toolGrant ? { toolGrant: fullConfig.toolGrant } : {}),
        ...(fullConfig?.toolCeiling ? { toolCeiling: fullConfig.toolCeiling } : {}),
        // Session workspaces: present only when set, so a session without one
        // projects exactly as before.
        ...(fullConfig?.workspace ? { workspace: fullConfig.workspace } : {}),
        ...(fullConfig?.workspaceDefaults !== undefined ? { workspaceDefaults: fullConfig.workspaceDefaults } : {}),
    };
}

/** Trusted in-process create options that are not identity selectors (a child keeps them; START-ID R2). */
const CHILD_TRUSTED_CREATE_KEYS: readonly string[] = Object.freeze(["identityAccess", "identityBindContext"]);

export class PilotSwarmClient {
    private config!: PilotSwarmClientOptions & { waitThreshold: number };
    private _catalog!: SessionCatalog;
    private _factStore: FactStore | null = null;
    private _modelProviderTypes: ModelProviderRegistry | null = null;
    private duroxideClient: any = null;
    private sessionConfigs = new Map<string, ManagedSessionConfig>();
    private sessionEventHandles = new Map<string, PilotSwarmSession>();
    private liveEventWakeConnected = false;
    /** parentSessionId for sub-agent sessions. */
    private parentSessionIds = new Map<string, string>();
    /** nestingLevel for sub-agent sessions. */
    private nestingLevels = new Map<string, number>();
    /** System session flag. */
    systemSessions = new Set<string>();
    private activeOrchestrations = new Map<string, string>();
    /**
     * The orchestration version _startSessionsAt chose for new sessions; null = the latest version,
     * read when a session starts (never captured at construction, so no import order can freeze it).
     */
    private sessionStartVersion: string | null = null;
    private lastSeenStatusVersion = new Map<string, number>();
    private lastSeenIteration = new Map<string, number>();
    private lastSeenResponseVersion = new Map<string, number>();
    private activeWaitControllers = new Set<AbortController>();
    private activeWaitPromises = new Set<Promise<unknown>>();
    private started = false;
    /** True when the store, catalog and fact store are a worker's own, lent by _startOnShared: stop() leaves them open. */
    private borrowedStorage = false;
    /** Tracks agentId bound to each session (for policy and title prefixing). */
    private sessionAgentIds = new Map<string, string>();
    /** Startup-registered ToolsSandbox providers for resolving pinned dedicated profiles. */
    private _toolsSandboxProviders = new ToolsSandboxProviderRegistry();
    /**
     * Bounded cache of immutable Worker (`{ kind: "null" }`) session IDs
     * so `send()` / `sendEvent()` never issue an extra sandbox-binding DB query
     * on Worker sessions. A Worker session's kind is immutable for its lifetime
     * and can never become managed or be detached from a sandbox.
     */
    private readonly _knownNullSandboxSessions = new Set<string>();

    private _noteKnownNullSandboxSession(sessionId: string): void {
        if (!this._knownNullSandboxSessions) return;
        if (this._knownNullSandboxSessions.size >= 4096) {
            const oldest = this._knownNullSandboxSessions.values().next().value;
            if (oldest !== undefined) this._knownNullSandboxSessions.delete(oldest);
        }
        this._knownNullSandboxSessions.add(sessionId);
    }
    /** Effective session policy (set via config from worker). */
    private get _sessionPolicy(): import("./types.js").SessionPolicy | null {
        return this.config.sessionPolicy ?? null;
    }
    /** Allowed agent names (set via config from worker). */
    private get _allowedAgentNames(): string[] {
        return this.config.allowedAgentNames ?? [];
    }

    constructor(options: PilotSwarmClientOptions | PilotSwarmWebOptions) {
        assertUnambiguousProvider(options, "PilotSwarmClient");
        if (isWebOptions(options)) {
            // Web mode — the supported public mode: talk to a deployment's
            // Web API instead of the datastore. The returned object carries
            // the same session-handle programming model (WebPilotSwarmClient).
            return new WebPilotSwarmClient(options) as unknown as PilotSwarmClient;
        }
        this.config = {
            ...options,
            waitThreshold: options.waitThreshold ?? 30,
        };
        const sandboxProviders = [
            ...(options.hostExtensions?.toolsSandboxProviders ?? []),
            ...(options.toolsSandboxProviders ?? []),
        ];
        for (const p of sandboxProviders) {
            this._toolsSandboxProviders.register(p);
        }
        this._toolsSandboxProviders.freeze();
    }

    // ─── Session Management ──────────────────────────────────

    async createSession(config?: Omit<ManagedSessionConfig, "workspace"> & {
        /** Session workspaces: the working folder. `schema` may be left out; the folder-text check normalizes it. */
        workspace?: SessionWorkspace | { root: string; folder?: string } | null;
        sessionId?: string;
        onUserInputRequest?: UserInputHandler;
        /** Names of tools registered on the worker via worker.registerTools(). */
        toolNames?: string[];
        /** If this session is a sub-agent, the parent session ID. */
        parentSessionId?: string;
        /** Nesting level for sub-agent depth tracking. */
        nestingLevel?: number;
        /** Agent ID to bind this session to (for policy validation and title prefixing). */
        agentId?: string;
        /** Authenticated owner to associate with the new session. */
        owner?: SessionOwnerInfo | null;
        /** Optional visual session group assignment. */
        groupId?: string | null;
        /** Sharing level for a new ROOT session (children resolve through their root). */
        visibility?: SessionVisibility | null;
        /**
         * Stage 2 review S2RT-F3: a sub-agent that counts toward its parent's budget of running children (spawn_agent): the
         * catalog counts it under the parent's lock in the creation's transaction (child-budget.ts) and refuses a full one.
         */
        childBudget?: { max: number } | null;
        /**
         * Review DRR-1 (a Workflow agent state's session): a deleted session with this id is refused (code SESSION_DELETED)
         * and stays deleted; without it a create brings a deleted row back, as before.
         */
        refuseDeleted?: boolean;
        /** Optional ToolsSandbox placement selection (Worker null, Dedicated profile, or Shared named sandbox). */
        toolsSandbox?: ToolsSandboxSelection;
        /**
         * START-ID: the registered logical identity a new ROOT binds to, for good (identity-registry.ts). Taken literally
         * ("default" is the registration named default); omitted: the configured default. Checked here, at the create
         * boundary, with `owner` as the verified principal, before anything is written, queued or acquired. The retired
         * identityMode is refused by presence. A child names no selector: it inherits its parent's identity.
         */
        identity?: string;
        /** @deprecated Use identity. The same single name; with identity it is a conflict. */
        identityId?: string;
        /** Where the create came in, for the identity's bind rule. Trusted in-process callers only; defaults to the SDK. */
        identityBindContext?: IdentityBindContext;
        /**
         * Who authorizes creating a child under an identity session — its owner, or a
         * session of its own tree. Without it, creating under an identity session is refused.
         */
        identityAccess?: IdentityAccess;
        /** Set only by the worker's Workflow agent host for an agent step (identity-sessions.ts). */
        [WORKFLOW_STEP_PARENT]?: true;
    }): Promise<PilotSwarmSession> {
        return this._createSessionImpl(config);
    }

    /**
     * @internal Worker-internal child session creation that passes an inherited
     * ToolsSandbox placement into the CMS transaction atomically
     * without altering the stock public `createSession` signature.
     */
    async _createSessionWithToolsSandbox(
        config: Parameters<PilotSwarmClient["createSession"]>[0] & {
            toolsSandbox?: import("./tools-sandbox.js").ToolsSandboxSelection;
            resolvedToolsSandboxProfile?: import("./cms.js").ResolvedToolsSandboxProfileRef | null;
        },
    ): Promise<PilotSwarmSession> {
        const { toolsSandbox, resolvedToolsSandboxProfile, ...rest } = config;
        return this._createSessionImpl(rest, { toolsSandbox, resolvedToolsSandboxProfile });
    }

    private async _createSessionImpl(
        config?: Parameters<PilotSwarmClient["createSession"]>[0],
        sandboxOpts?: {
            toolsSandbox?: import("./tools-sandbox.js").ToolsSandboxSelection;
            resolvedToolsSandboxProfile?: import("./cms.js").ResolvedToolsSandboxProfileRef | null;
        },
    ): Promise<PilotSwarmSession> {
        // START-ID, R2 = A: a child names no identity selector at all (the parent's own, null or undefined included); the
        // typed refusal comes first, before any lookup or catalog write. Trusted in-process options are not selectors.
        if (config?.parentSessionId) {
            readCreateSelector(config, { child: true, publicInput: false, ignoreKeys: CHILD_TRUSTED_CREATE_KEYS });
        }
        // START-ID: a root's selector is read first, on the options as given (retired, mixed, malformed refuse before any
        // default, admission or lookup). Trusted in-process keys (owner, identityBindContext, identityAccess) stay allowed.
        const selection = config?.parentSessionId ? {} : readCreateSelector(config, {
            accepted: ["identity", "identityId"], publicInput: false, ignoreKeys: CHILD_TRUSTED_CREATE_KEYS,
        });
        // ── Policy enforcement (client-side) ─────────────────
        let stepParent: WorkflowStepParent | null = null;
        if (config?.parentSessionId) {
            if (config[WORKFLOW_STEP_PARENT] === true) {
                stepParent = await authorizeWorkflowStepParent(this._catalog as any, config.parentSessionId, config.owner);
            }
            if (!stepParent) {
                await checkSessionInteraction(this._catalog as any, { access: config.identityAccess }, config.parentSessionId, { action: "Spawn under", kind: "spawn" });
            }
        }
        const isSubAgent = !!config?.parentSessionId;
        let requestedToolsSandbox = config?.toolsSandbox;

        if (requestedToolsSandbox !== undefined) {
            if (isSubAgent) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Child sessions inherit their parent's toolsSandbox and cannot specify an override.",
                });
            }
            validateToolsSandboxSelection(requestedToolsSandbox);
        }

        const assertOwnerBoundRoot = () => {
            // Also refused on a managed identity (Entra) database (env or catalog).
            const disabled = identitySessionsDisabledReason(process.env, { catalog: this._catalog });
            // START-ID refusal order, step 6: an owner-bound name with identity sessions off is the one generic selection
            // refusal for the caller, like any unavailable name; the platform reason is not disclosed on create.
            if (disabled) throw identityBindError(IDENTITY_NOT_BINDABLE);
            if (isSubAgent) {
                throw new IdentitySessionError("An identity session must be a root session; children inherit their parent's identity.", IDENTITY_SESSION_DENIED, 400);
            }
            if (!config?.owner?.provider || !config?.owner?.subject) {
                throw new IdentitySessionError("An identity session requires an authenticated owner.", IDENTITY_SESSION_DENIED, 400);
            }
        };

        // The identity binding: resolved and bind-checked here, at the authoritative create boundary, on every attempt.
        let identityMode: SessionIdentityMode | undefined;
        let identityId: string | null = null;
        // Requirement 16: the root's verified picker context ({ surface, restrictedClient }), stored on its row once.
        let rootBindContext: RootBindRecord | null = null;
        if (!isSubAgent) {
            const registry = identityRegistry();
            const owner = config?.owner;
            const principal = owner?.provider && owner?.subject ? { provider: String(owner.provider), subject: String(owner.subject) } : null;
            const ctx: IdentityBindContext = config?.identityBindContext
                ?? { surface: "sdk", route: config?.agentId ? "agent" : "generic", ...(config?.agentId ? { agentName: config.agentId } : {}) };
            const bound = registry.resolveCreate({
                ...(selection.identityId !== undefined ? { identityId: selection.identityId } : {}),
            }, principal, ctx, { legacyPins: legacyIdentityPins() });
            identityId = bound.id;
            rootBindContext = rootBindRecord(ctx);
            if (registry.projectedMode(bound.id) === "user") {
                // MCP asserts no signed-in person: an owner-bound identity is not bindable there.
                if (ctx.surface === "mcp") throw identityBindError(IDENTITY_NOT_BINDABLE);
                // A Workflow's coordinating root binds like any root (owner, privacy, admission below), unless the
                // bound identity does not declare Workflows.
                if (ctx.route === "workflow" && !registeredIdentityFeatures(bound.id).workflows) {
                    throw new IdentitySessionError(WORKFLOWS_NOT_AS_YOU, IDENTITY_SESSION_DENIED, 400);
                }
                assertOwnerBoundRoot();
                identityMode = "user";
                // A sandbox runs with its provider's identity, never as the owner: an explicit choice is refused, and a
                // person's or the deployment's default sandbox does not apply.
                if (requestedToolsSandbox && requestedToolsSandbox.kind !== "null") throw ownerBoundSandboxRefusal();
                requestedToolsSandbox = { kind: "null" };
            }
        } else {
            // A child inherits its parent's identity. A parent whose stored identity id is removed or mode-incompatible
            // starts no child: nothing is written or queued under it.
            // A session with a parent id is never a root, a system child included: a parent identity read that fails or does
            // not answer in time, or a parent that is not there, refuses the create before anything is written.
            let parent: Awaited<ReturnType<NonNullable<SessionCatalog["getSessionIdentity"]>>> | null = null;
            if (this._catalog?.getSessionIdentity) {
                try {
                    parent = await parentReadWithin(this._catalog.getSessionIdentity(config!.parentSessionId!));
                } catch (error) {
                    if (error instanceof IdentitySessionError) throw error;
                    throw identityParentUnavailable(config?.sessionId ?? null, config!.parentSessionId!, isTransientCmsError(error));
                }
                if (!parent) throw identityParentMissing(config?.sessionId ?? null, config!.parentSessionId!);
            }
            const inherited = parent ? resolveSessionIdentityId(parent.identity, parent.mode, storedIdentityBinding(parent)) : null;
            if (parent && typeof parent.identity === "string" && parent.identity !== "" && !inherited) {
                throw new IdentitySessionError(
                    `Create refused: the identity of session ${config!.parentSessionId} is no longer registered as it was; no child was created.`,
                    IDENTITY_LOOKUP_UNAVAILABLE, 503);
            }
        }

        const policy = this._sessionPolicy;

        // The "default" agent is a prompt overlay, not a session-level agent.
        // Reject it unconditionally regardless of policy mode.
        const agentId = config?.agentId;
        if (agentId === "default" && !isSubAgent) {
            throw new Error(
                'Session creation rejected: "default" is a prompt overlay, not a selectable agent.',
            );
        }

        if (policy && policy.creation?.mode === "allowlist" && !isSubAgent) {
            if (!agentId && !policy.creation.allowGeneric) {
                throw new Error(
                    "Session creation policy violation: generic sessions are not allowed. " +
                    "Use createSessionForAgent() to specify an agent.",
                );
            }
            if (agentId && !this._allowedAgentNames.includes(agentId)) {
                throw new Error(
                    `Session creation policy violation: agent "${agentId}" is not in the allowed agent list.`,
                );
            }
        }

        // Session workspaces: the folder-text check runs here, in process.
        // Root names are checked by the worker, which knows the roots.
        let workspace: SessionWorkspace | undefined;
        if (config?.workspace !== undefined && config?.workspace !== null) {
            const checked = validateWorkspaceText(config.workspace);
            if (!checked.ok) {
                throw Object.assign(new Error(`${checked.code}: ${checked.message}`), { code: checked.code, status: 400 });
            }
            workspace = checked.workspace;
        }

        const sessionId = config?.sessionId ?? crypto.randomUUID();
        const resolved = await this._resolveCreationModel(config ?? {}, false, {
            strictExplicitSettings: !isSubAgent,
        });
        const { workspace: _rawWorkspace, ...configWithoutWorkspace } = config ?? {};
        const resolvedConfig = {
            ...configWithoutWorkspace,
            ...(resolved ? {
                model: resolved.model,
                reasoningEffort: resolved.reasoning as ManagedSessionConfig["reasoningEffort"],
                contextTier: resolved.context as ManagedSessionConfig["contextTier"],
            } : {}),
        };
        let fullConfig: ManagedSessionConfig | undefined;
        if (config || resolved) {
            fullConfig = {
                model: resolvedConfig.model,
                reasoningEffort: resolvedConfig.reasoningEffort,
                contextTier: resolvedConfig.contextTier,
                systemMessage: resolvedConfig.systemMessage,
                boundAgentName: resolvedConfig.boundAgentName,
                boundAgentPackageId: resolvedConfig.boundAgentPackageId,
                boundAgentSource: resolvedConfig.boundAgentSource,
                ...(!isSubAgent && (resolvedConfig.boundAgentName || agentId) ? {
                    namedAgentToolAdditions: resolvedConfig.namedAgentToolAdditions
                        ?? projectSerializableSessionConfig(resolvedConfig, undefined).toolNames ?? [],
                } : {}),
                detachedPackageToolPolicy: resolvedConfig.detachedPackageToolPolicy,
                promptLayering: resolvedConfig.promptLayering,
                childContract: resolvedConfig.childContract,
                tools: resolvedConfig.tools,
                workingDirectory: resolvedConfig.workingDirectory,
                hooks: resolvedConfig.hooks,
                waitThreshold: resolvedConfig.waitThreshold ?? this.config.waitThreshold,
                toolNames: resolvedConfig.toolNames,
                ...(resolvedConfig.toolGrant ? { toolGrant: resolvedConfig.toolGrant } : {}),
                ...(resolvedConfig.toolCeiling ? { toolCeiling: resolvedConfig.toolCeiling } : {}),
                ...(workspace ? { workspace } : {}),
                ...(resolvedConfig.workspaceDefaults !== undefined ? { workspaceDefaults: resolvedConfig.workspaceDefaults } : {}),
            };
        }

        // CMS: write session record (state=pending, no orchestration yet).
        // The creation config is persisted alongside it (migration 0072) so
        // the orchestration start can rebuild it on ANY process — the
        // in-memory map below only covers the process that ran this create.
        // JSON round-trip strips undefined fields for clean JSONB.
        // A workflow session's id is refused below, before any local config,
        // event or handle exists for it.
        // Resolve effective ToolsSandbox selection once and pin profile revision
        // before atomic CMS session creation (migration 0115).
        // When the catalog handles defaults/restore/parent inheritance in-tx
        // (`handlesToolsSandboxCreateInTx`), skip pre-create round trips on Worker paths
        // while keeping every fail-closed check (missing methods, detached/missing binding).
        let effectiveToolsSandbox: ToolsSandboxSelection = { kind: "null" };
        let resolvedToolsSandboxProfile: ResolvedToolsSandboxProfileRef | null = null;
        let inheritParentToolsSandbox = false;
        let resolveToolsSandboxDefaultInTx = false;
        const resolveDedicatedProfileRef = async (profileId: string): Promise<ResolvedToolsSandboxProfileRef> => {
            const resolvedProf = await this._toolsSandboxProviders.resolveProfile(profileId);
            if (!resolvedProf.profile.modes.includes("dedicated")) {
                throw new ToolsSandboxProviderError({
                    code: "PROFILE_UNAVAILABLE",
                    retryable: false,
                    message: `ToolsSandbox profile "${profileId}" does not support dedicated mode.`,
                });
            }
            const ref = {
                providerId: resolvedProf.providerId,
                profileId: resolvedProf.profile.profileId,
                profileRevision: resolvedProf.profile.revision,
            };
            // A Windows session keeps its profile snapshot from its creation:
            // it names the operating system the saved folder is for.
            const caps = await this._toolsSandboxProviders.get(ref.providerId)?.getExecutorCapabilities?.(ref);
            return caps?.sandboxOs === "windows"
                ? { ...ref, profileSnapshot: buildToolsSandboxProfileSnapshot(resolvedProf.profile, caps) }
                : ref;
        };
        const handlesCreateInTx = (this._catalog as any)?.handlesToolsSandboxCreateInTx === true;

        if (sandboxOpts?.toolsSandbox !== undefined) {
            effectiveToolsSandbox = validateToolsSandboxSelection(sandboxOpts.toolsSandbox);
            resolvedToolsSandboxProfile = sandboxOpts.resolvedToolsSandboxProfile ?? null;
        } else if (isSubAgent && config?.parentSessionId) {
            // Fail closed with SANDBOX_BINDING_MISSING if catalog lacks sandbox methods
            // or if the parent binding is absent/unreadable; never quietly place a child on Worker.
            if (typeof this._catalog.requireSessionSandboxBinding !== "function") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session catalog cannot verify parent session "${config.parentSessionId}" sandbox binding.`,
                });
            }
            if (handlesCreateInTx) {
                inheritParentToolsSandbox = true;
            } else {
                const parentBinding = await this._catalog.requireSessionSandboxBinding(config.parentSessionId);
                if (parentBinding.membershipState !== "active") {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_DETACHED",
                        retryable: false,
                        message: "Cannot spawn a child from a detached session.",
                    });
                }
                if (parentBinding.kind !== "null") {
                    const parentSandbox = parentBinding.sandboxId
                        ? await this._catalog.getToolsSandbox(parentBinding.sandboxId)
                        : null;
                    if (!parentSandbox) {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: "Parent session sandbox binding is missing its sandbox record.",
                        });
                    }
                    if (parentBinding.kind === "dedicated") {
                        effectiveToolsSandbox = { kind: "dedicated", profileId: parentSandbox.profileId };
                        resolvedToolsSandboxProfile = {
                            providerId: parentSandbox.providerId,
                            profileId: parentSandbox.profileId,
                            profileRevision: parentSandbox.profileRevision,
                        };
                    } else {
                        effectiveToolsSandbox = { kind: "shared", sandboxId: parentSandbox.sandboxId };
                    }
                }
            }
        } else if (!isSubAgent) {
            if (requestedToolsSandbox !== undefined) {
                effectiveToolsSandbox = requestedToolsSandbox;
                if (effectiveToolsSandbox.kind !== "null") {
                    // Refuse before a provider is asked. A retry of a creation that exists is not checked; the
                    // catalog decides again in its transaction, so a deleted session gets no way around the flag.
                    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RequestStartSession
                    const enabled = await this._catalog.isToolsSandboxEnabled?.(config?.owner ?? null) ?? null;
                    const retry = enabled !== true && config?.sessionId
                        ? await this._catalog.getSessionSandboxBinding?.(sessionId) : null;
                    if (!retry) applyToolsSandboxFlag(effectiveToolsSandbox, enabled, true);
                }
                if (effectiveToolsSandbox.kind === "dedicated") {
                    resolvedToolsSandboxProfile = await resolveDedicatedProfileRef(effectiveToolsSandbox.profileId);
                }
            } else if (handlesCreateInTx) {
                if (typeof this._catalog.getSessionSandboxBinding !== "function"
                    || typeof this._catalog.resolveEffectiveToolsSandboxSelection !== "function") {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BINDING_MISSING",
                        retryable: false,
                        message: "Session catalog does not implement ToolsSandbox selection resolution.",
                    });
                }
                resolveToolsSandboxDefaultInTx = true;
            } else {
                // Non-PG mock catalog path: preserve prior-binding check and default resolution.
                let restoredFromPrior = false;
                if (config?.sessionId) {
                    if (typeof this._catalog.getSessionSandboxBinding !== "function") {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: `Session catalog cannot read prior sandbox binding for session "${sessionId}".`,
                        });
                    }
                    const priorBinding = await this._catalog.getSessionSandboxBinding(sessionId);
                    if (priorBinding) {
                        if (priorBinding.kind === "null") {
                            effectiveToolsSandbox = { kind: "null" };
                            restoredFromPrior = true;
                        } else {
                            const priorSandbox = priorBinding.sandboxId
                                ? await this._catalog.getToolsSandbox(priorBinding.sandboxId)
                                : null;
                            if (!priorSandbox) {
                                throw new ToolsSandboxError({
                                    code: "SANDBOX_BINDING_MISSING",
                                    retryable: false,
                                    message: "Restored session's prior sandbox binding is missing its sandbox record.",
                                });
                            }
                            if (priorBinding.kind === "dedicated") {
                                effectiveToolsSandbox = { kind: "dedicated", profileId: priorSandbox.profileId };
                                resolvedToolsSandboxProfile = {
                                    providerId: priorSandbox.providerId,
                                    profileId: priorSandbox.profileId,
                                    profileRevision: priorSandbox.profileRevision,
                                };
                            } else {
                                effectiveToolsSandbox = { kind: "shared", sandboxId: priorSandbox.sandboxId };
                            }
                            restoredFromPrior = true;
                        }
                    } else if (await this._catalog.hasSessionRow(sessionId)) {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: `Existing session "${sessionId}" is missing its durable sandbox binding.`,
                        });
                    }
                }
                if (!restoredFromPrior) {
                    if (typeof this._catalog.resolveEffectiveToolsSandboxSelection !== "function") {
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: "Session catalog does not implement ToolsSandbox selection resolution.",
                        });
                    }
                    const ownerId = tryCanonicalToolsSandboxOwnerId(config?.owner);
                    effectiveToolsSandbox = await this._catalog.resolveEffectiveToolsSandboxSelection({
                        explicit: requestedToolsSandbox,
                        ownerId,
                    });
                    if (effectiveToolsSandbox.kind === "dedicated") {
                        resolvedToolsSandboxProfile = await resolveDedicatedProfileRef(effectiveToolsSandbox.profileId);
                    }
                }
            }
        }

        // Dedicated sessions without an explicit workspace resolve and pin the SAME
        // default folder set as Worker sessions (home as working folder + deployment default extras).
        // If defaults cannot be resolved, refuse session creation clearly. Without any default folder, or with
        // `workspaceDefaults: null`, a session starts in an empty folder of its sandbox.
        // A Windows sandbox has its own folder, which the provider chooses for the owner. It is saved beside
        // an explicit workspace too, so that no later turn adds the Worker's default folders.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla PrepareStartFolder, RefuseStartFolder
        const resolveDedicatedDefaults = async (profile: ResolvedToolsSandboxProfileRef | null) => {
            const windows = profile?.profileSnapshot?.sandboxOs === "windows";
            if (windows && resolvedConfig.workspaceDefaults === null && !workspace) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: false,
                    message: "A Windows sandbox needs your Windows folder; default folders cannot be disabled without an explicit workspace.",
                });
            }
            if (resolvedConfig.workspaceDefaults === undefined && typeof this.config.workspaceProvider?.defaultFolders === "function") {
                const parentRow = config?.parentSessionId
                    ? await this._catalog.getSession(config.parentSessionId).catch(() => null)
                    : null;
                let defaultsError: string | null = null;
                let refusal: string | null = null;
                let resolvedDefaults: Awaited<ReturnType<typeof resolveWorkspaceDefaults>> | null = null;
                try {
                    resolvedDefaults = await resolveWorkspaceDefaults(this.config.workspaceProvider, {
                        sessionId,
                        rootSessionId: parentRow?.rootSessionId ?? config?.parentSessionId ?? sessionId,
                        owner: config?.owner ?? parentRow?.owner ?? null,
                        isSystem: Boolean((config as any)?.isSystem),
                        ...(profile ? { target: workspaceDefaultsTarget(profile) } : {}),
                    }, {
                        onError: (msg, error) => {
                            defaultsError = msg;
                            if (windows && error?.code === "WORKSPACE_FORBIDDEN") refusal = String(error.message);
                        },
                    });
                } catch (err) {
                    if (isToolsSandboxError(err) || isToolsSandboxProviderError(err)) throw err;
                    defaultsError = err instanceof Error ? err.message : String(err);
                }
                if (refusal) throw new ToolsSandboxError({ code: "WORKSPACE_FORBIDDEN", retryable: false, message: refusal });
                if (defaultsError) {
                    throw new ToolsSandboxError({
                        code: "WORKSPACE_UNAVAILABLE",
                        retryable: true,
                        message: `Default workspace folders could not be resolved for Dedicated sandbox: ${defaultsError}`,
                    });
                }
                const capturedDefaults = sandboxDefaultsRecord(resolvedDefaults);
                const noFolders = namesNoDefaultFolder(capturedDefaults);
                if (noFolders && windows && workspace) return null;
                if (windows && !capturedDefaults.workingFolder) {
                    throw new ToolsSandboxError({
                        code: "WORKSPACE_UNAVAILABLE",
                        retryable: false,
                        message: "No default workspace folders could be resolved for this Dedicated sandbox session.",
                    });
                }
                if (noFolders) return capturedDefaults;
                const refused = refuseUnusableSandboxFolders({
                    provider: this.config.workspaceProvider, owner: config?.owner ?? parentRow?.owner ?? null,
                });
                if (refused) throw new ToolsSandboxError({ code: refused.code, retryable: false, message: refused.message });
                return capturedDefaults;
            }
            if (!windows || resolvedConfig.workspaceDefaults !== undefined) return undefined;
            if (workspace) return null;
            throw new ToolsSandboxError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: false,
                message: "No workspace provider can choose the folder of this Windows session.",
            });
        };
        if (effectiveToolsSandbox.kind === "dedicated"
            && (resolvedToolsSandboxProfile?.profileSnapshot?.sandboxOs === "windows" || (!workspace && this.config.workspaceProvider))) {
            const capturedDefaults = await resolveDedicatedDefaults(resolvedToolsSandboxProfile);
            if (capturedDefaults !== undefined) {
                resolvedConfig.workspaceDefaults = capturedDefaults;
                if (fullConfig) fullConfig.workspaceDefaults = capturedDefaults;
            }
        }
        if (effectiveToolsSandbox.kind !== "null" && workspace) {
            const managedExtra = validateManagedWorkspaceExtraNames(workspace);
            if (!managedExtra.ok) {
                throw Object.assign(new Error(`${managedExtra.code}: ${managedExtra.message}`), {
                    code: managedExtra.code,
                    status: 400,
                });
            }
        }
        // Folders that a sandbox can never get. A child has its parent's owner. When the catalog picks the kind
        // in its transaction, it refuses there. A client without a folder provider leaves that check to the turn.
        const folderRefusal = workspace ? refuseUnusableSandboxFolders({
            ...(this.config.workspaceProvider ? { provider: this.config.workspaceProvider } : {}),
            ...(config?.parentSessionId ? {} : { owner: config?.owner ?? null }),
        }) : null;
        if (folderRefusal && effectiveToolsSandbox.kind !== "null") {
            throw new ToolsSandboxError({ code: folderRefusal.code, retryable: false, message: folderRefusal.message });
        }
        // A sandboxed session takes no sub-folder of the person's home. When
        // the catalog picks the kind in its transaction (a default, or the
        // parent's binding), it refuses there. A failed home lookup is not
        // "no home": a sandboxed binding is refused as retryable.
        let refuseHomeSubFolderInTx = false;
        let homeFolderUnverifiedInTx: string | undefined;
        if (workspace && !(config as any)?.isSystem && this.config.workspaceProvider?.defaultFolders
            && (effectiveToolsSandbox.kind !== "null" || resolveToolsSandboxDefaultInTx || inheritParentToolsSandbox)) {
            let lookup: ManagedHomeLookup;
            try {
                const homeOwner = config?.owner
                    ?? (config?.parentSessionId ? (await this._catalog.getSession(config.parentSessionId))?.owner : null)
                    ?? null;
                lookup = homeOwner
                    ? await lookupManagedHomeFolder(this.config.workspaceProvider, { sessionId, owner: homeOwner })
                    : { ok: true, home: null };
            } catch (error: any) {
                lookup = { ok: false, refusal: { ok: false, code: "WORKSPACE_UNAVAILABLE", retryable: true, policyUnverified: true,
                    message: `Your home folder could not be checked (${error?.message ?? error}); retry shortly.` } };
            }
            // An owner that is not a valid sandbox owner is refused by the
            // owner checks that follow; only an unchecked rule is refused here.
            if (!lookup.ok && lookup.refusal.policyUnverified !== true) lookup = { ok: true, home: null };
            if (!lookup.ok) {
                if (effectiveToolsSandbox.kind !== "null") {
                    throw new ToolsSandboxError({ code: lookup.refusal.code, retryable: lookup.refusal.retryable, message: lookup.refusal.message });
                }
                homeFolderUnverifiedInTx = lookup.refusal.message;
            } else if (findHomeSubFolder(workspaceFolderRefs(workspace), lookup.home)) {
                if (effectiveToolsSandbox.kind !== "null") {
                    throw Object.assign(new Error(`WORKSPACE_FORBIDDEN: ${MANAGED_HOME_SUBFOLDER_MESSAGE}`), {
                        code: "WORKSPACE_FORBIDDEN",
                        status: 403,
                    });
                }
                refuseHomeSubFolderInTx = true;
            }
        }

        const configForRow = fullConfig ?? this.sessionConfigs.get(sessionId);
        const createRow = async (prepared?: PreparedToolsSandboxDefault) => {
            await this._catalog.createSession(sessionId, {
                ...(config?.childBudget && config.parentSessionId ? { childBudget: config.childBudget } : {}),
                ...(config?.refuseDeleted ? { refuseDeleted: true } : {}),
                ...(config?.[WORKFLOW_STEP_PARENT] === true && config.parentSessionId ? { workflowStep: true } : {}),
                model: resolvedConfig.model,
                reasoningEffort: resolvedConfig.reasoningEffort ?? undefined,
                contextTier: resolvedConfig.contextTier ?? undefined,
                modelResolutionSource: resolved?.source,
                parentSessionId: config?.parentSessionId,
                ...(agentId ? { agentId } : {}),
                owner: config?.owner ?? null,
                groupId: config?.groupId ?? null,
                visibility: identityMode === "user" || (identityId && identityRegistry().get(identityId)?.sharing === "private")
                    ? "private" : (config?.visibility ?? null),
                ...(identityMode === "user" ? { identityMode: "user" as const } : {}),
                ...(identityId ? { identityId } : {}),
                // BC14: the boundary's verified pin goes to storage with the name; storage never defaults either.
                ...(identityId && !isSubAgent ? { identityPin: rootIdentityBinding(identityId)?.identityPin ?? null } : {}),
                ...(identityId && !isSubAgent ? { identityAdmission: admitIdentityRoot(sessionId, identityId) } : {}),
                ...(rootBindContext && !isSubAgent ? { identityBindContext: rootBindContext } : {}),
                ...(effectiveToolsSandbox.kind !== "null" || requestedToolsSandbox !== undefined || sandboxOpts?.toolsSandbox !== undefined ? { toolsSandbox: effectiveToolsSandbox } : {}),
                ...(resolvedToolsSandboxProfile ? { resolvedToolsSandboxProfile } : {}),
                ...(resolveToolsSandboxDefaultInTx ? { resolveToolsSandboxDefault: true, preparedToolsSandboxDefault: prepared } : {}),
                ...(inheritParentToolsSandbox ? { inheritParentToolsSandbox: true } : {}),
                ...((config as any)?.toolsSandboxRefuseManagedParent ? { toolsSandboxRefuseManagedParent: true } : {}),
                ...(folderRefusal ? { toolsSandboxFolderRefusal: { code: folderRefusal.code, message: folderRefusal.message } } : {}),
                ...(refuseHomeSubFolderInTx ? { toolsSandboxRefuseHomeSubFolder: true } : {}),
                ...(homeFolderUnverifiedInTx ? { toolsSandboxHomeFolderUnverified: homeFolderUnverifiedInTx } : {}),
                ...(workspace ? { toolsSandboxWorkspaceSpec: workspace as unknown as Record<string, unknown> } : {}),
                creationConfig: configForRow
                    ? {
                        ...JSON.parse(JSON.stringify(projectSerializableSessionConfig(configForRow, this.config.waitThreshold))),
                        ...(config?.nestingLevel !== undefined ? { bootstrapNestingLevel: config.nestingLevel } : {}),
                    }
                    : null,
            });
        };
        // The catalog reads the default sandbox in its transaction. When that is a Dedicated profile, its
        // provider and folders are asked here, outside the transaction, and the creation runs again.
        const createRowWithDefault = async (prepared?: PreparedToolsSandboxDefault, prepares = 0): Promise<void> => {
            try {
                await createRow(prepared);
            } catch (err) {
                if (!(err instanceof ToolsSandboxDefaultNotPrepared)) throw err;
                if (prepares === 2) {
                    throw new ToolsSandboxError({
                        code: "SANDBOX_BUSY",
                        retryable: true,
                        message: "The default sandbox changed while the session was created. Try again.",
                    });
                }
                const profile = await resolveDedicatedProfileRef(err.profileId).catch(refuseGoneToolsSandboxDefault);
                const workspaceDefaults = profile.profileSnapshot ? await resolveDedicatedDefaults(profile) : undefined;
                await createRowWithDefault({ profile, workspaceDefaults }, prepares + 1);
            }
        };
        try {
            await createRowWithDefault();
        } catch (err) {
            // START-ID refusal order, step 6: the writer's own feature-off refusal reads like any unavailable name.
            if ((err as { code?: unknown })?.code === IDENTITY_SESSIONS_DISABLED) throw identityBindError(IDENTITY_NOT_BINDABLE);
            // Map missing/non-shared/other-owner shared sandbox join FORBIDDEN to uniform 404 NOT_FOUND using typed details.reason.
            if (isToolsSandboxError(err) && err.code === "FORBIDDEN"
                && err.details?.reason === "shared_sandbox_unavailable") {
                throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
            }
            throw err;
        }
        // The catalog leaves a workflow session's row unchanged. Reading it back
        // tells this caller the id is not an ordinary session it may hold a
        // handle on.
        const [createdRow, createdConfig] = await Promise.all([
            this._catalog.getSession(sessionId),
            this._catalog.getSessionCreationConfig ? this._catalog.getSessionCreationConfig(sessionId) : Promise.resolve(null),
        ]);
        if (createdRow?.sessionKind === "workflow" || createdConfig?.workflow) {
            throw Object.assign(new Error(`Session ${sessionId} already exists as a workflow session; no session was created.`),
                { code: "SESSION_EXISTS", status: 409 });
        }
        const resolvedCreatedKind = createdRow?.toolsSandboxKind ?? createdRow?.toolsSandbox?.kind;
        if (resolvedCreatedKind === "null" || (resolvedCreatedKind === undefined && effectiveToolsSandbox.kind === "null")) {
            this._noteKnownNullSandboxSession(sessionId);
        }
        // The catalog decides the folders of a Windows session whose sandbox it chose or already had.
        if (fullConfig && createdConfig && (resolvedCreatedKind === "dedicated" || resolvedToolsSandboxProfile?.profileSnapshot)) {
            fullConfig.workspace = createdConfig.workspace as typeof fullConfig.workspace;
            fullConfig.workspaceDefaults = createdConfig.workspaceDefaults as typeof fullConfig.workspaceDefaults;
        }
        if (stepParent && config?.parentSessionId) {
            await assertWorkflowStepRow(this._catalog as any, sessionId, config.parentSessionId, stepParent);
        }
        if (fullConfig) this.sessionConfigs.set(sessionId, fullConfig);
        if (resolved) {
            await this._catalog.recordEvents(sessionId, [{
                eventType: "session.model_resolved",
                data: { model: resolved.model, source: resolved.source },
            }]).catch(() => {});
        }

        // Track parentSessionId for sub-agent orchestration input
        if (config?.parentSessionId) {
            this.parentSessionIds.set(sessionId, config.parentSessionId);
        }
        // Track nestingLevel for sub-agent depth enforcement
        if (config?.nestingLevel != null) {
            this.nestingLevels.set(sessionId, config.nestingLevel);
        }
        // Track agentId for orchestration input
        if (config?.agentId) {
            this.sessionAgentIds.set(sessionId, config.agentId);
        }

        return new PilotSwarmSession(sessionId, this, config?.onUserInputRequest, createdRow?.toolsSandbox ?? null);
    }

    /** The bound row's identity is exactly `requested`; otherwise the fixed 503 IDENTITY_BIND_CHECK_UNAVAILABLE. */
    private async _assertBoundIdentity(sessionId: string, requested: string): Promise<void> {
        let bound: unknown = null;
        try {
            const read = (this._catalog as any)?.getSessionIdentity;
            bound = typeof read === "function" ? (await read.call(this._catalog, sessionId))?.identity ?? null : null;
        } catch {
            bound = null;
        }
        if (bound !== requested) throw identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
    }

    /**
     * Create a session bound to a named agent.
     *
     * Validates that the agent exists in the loaded (non-system) agent list.
     * Sets the agentId on the session and applies a prefixed title:
     * `"Agent Title: <shortId>"`.
     *
     * @throws If the agent is not found, is a system agent, or policy rejects it.
     */
    async createSessionForAgent(agentName: string, opts?: {
        sessionId?: string;
        model?: string;
        reasoningEffort?: ManagedSessionConfig["reasoningEffort"];
        contextTier?: ManagedSessionConfig["contextTier"];
        onUserInputRequest?: UserInputHandler;
        toolNames?: string[];
        title?: string;
        splash?: string;
        splashMobile?: string;
        initialPrompt?: string;
        owner?: SessionOwnerInfo | null;
        groupId?: string | null;
        visibility?: SessionVisibility | null;
        /** Session workspaces: the working folder, { root, folder? }. */
        workspace?: SessionWorkspace | { root: string; folder?: string } | null;
        /** Optional ToolsSandbox placement selection. */
        toolsSandbox?: ToolsSandboxSelection;
        /** START-ID: the logical identity of the new root; see createSession. For an owner-bound one the caller checks the
         * agent's eligibility; the worker re-checks at bind. */
        identity?: string;
        /** @deprecated Use identity. */
        identityId?: string;
        /** Where the create came in, for the identity's bind rule (trusted in-process callers). */
        identityBindContext?: IdentityBindContext;
    }): Promise<PilotSwarmSession> {
        // START-ID: the selector first: retired, mixed or malformed refuses before the agent, a default or any lookup.
        const selection = readCreateSelector(opts, { accepted: ["identity", "identityId"], publicInput: false, ignoreKeys: CHILD_TRUSTED_CREATE_KEYS });
        // Validate the agent exists and is non-system
        const allowed = this._allowedAgentNames;
        if (!allowed.includes(agentName)) {
            throw new Error(
                `Cannot create session for agent "${agentName}": not found in loaded agents or is a system agent.`,
            );
        }

        const session = await this.createSession({
            ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
            model: opts?.model,
            reasoningEffort: opts?.reasoningEffort,
            contextTier: opts?.contextTier,
            toolNames: opts?.toolNames,
            onUserInputRequest: opts?.onUserInputRequest,
            agentId: agentName,
            boundAgentName: agentName,
            promptLayering: { kind: "app-agent" },
            owner: opts?.owner ?? null,
            groupId: opts?.groupId ?? null,
            visibility: opts?.visibility ?? null,
            ...(opts?.workspace != null ? { workspace: opts.workspace } : {}),
            ...(opts?.toolsSandbox !== undefined ? { toolsSandbox: opts.toolsSandbox } : {}),
            ...(selection.identityId !== undefined ? { identity: selection.identityId } : {}),
            identityBindContext: opts?.identityBindContext ?? { surface: "sdk", route: "agent", agentName },
        });

        // START-ID post-bind check: a create that asked for an identity reads the bound row back and compares it with the
        // requested name before anything else happens to the root (metadata, the initial prompt, any dispatch). Only a
        // defect can make them differ or the row unreadable; either is the fixed 503, and the root is left as written.
        if (selection.identityId !== undefined) await this._assertBoundIdentity(session.sessionId, selection.identityId);

        // Set agent metadata in CMS (agentId + prefixed title)
        const shortId = session.sessionId.slice(0, 8);
        const agentTitle = opts?.title || (agentName.charAt(0).toUpperCase() + agentName.slice(1));
        await this._catalog.updateSession(session.sessionId, {
            agentId: agentName,
            title: `${agentTitle}: ${shortId}`,
            ...(opts?.splash ? { splash: opts.splash } : {}),
            ...(opts?.splashMobile ? { splashMobile: opts.splashMobile } : {}),
        });

        if (opts?.initialPrompt) {
            // Stamp the kickoff as a SYSTEM sender. It is the agent
            // definition's own opening instruction, not something a person
            // typed — but it goes onto the queue as a user-role prompt, and
            // an unstamped user-role message renders from the viewer's
            // perspective. That is why every packaged agent's instructions
            // appeared in the transcript under "You:".
            await session.send(opts.initialPrompt, {
                bootstrap: true,
                sender: { kind: "system", display: `${agentName} kickoff`, origin: "api" },
            });
        }

        return session;
    }

    /**
     * Create a system session (e.g. Sweeper Agent).
     *
     * System sessions are protected from deletion and appear with distinct
     * styling in the portal. They use the same orchestration as regular sessions.
     * Idempotent: if a system session already exists, it is resumed.
     */
    async createSystemSession(config: {
        model?: string;
        reasoningEffort?: ManagedSessionConfig["reasoningEffort"];
        systemMessage?: string;
        toolNames?: string[];
        title?: string;
        onUserInputRequest?: UserInputHandler;
    }): Promise<PilotSwarmSession> {
        // Check if a system session already exists — resume it
        const existingSessions = await this._catalog.listSessions();
        const existing = existingSessions.find(s => s.isSystem);
        if (existing) {
            this.systemSessions.add(existing.sessionId);
            return this.resumeSession(existing.sessionId, {
                model: config.model,
                systemMessage: config.systemMessage,
                toolNames: config.toolNames,
                onUserInputRequest: config.onUserInputRequest,
            });
        }

        const sessionId = crypto.randomUUID();
        const resolved = await this._resolveCreationModel(config, true, {
            strictExplicitSettings: config.reasoningEffort !== undefined,
        });
        if (!resolved) throw new Error("No system-eligible model provider is available.");
        this.systemSessions.add(sessionId);
        const fullConfig: ManagedSessionConfig = {
            model: resolved.model,
            reasoningEffort: (resolved.reasoning ?? undefined) as ManagedSessionConfig["reasoningEffort"],
            contextTier: (resolved.context ?? undefined) as ManagedSessionConfig["contextTier"],
            systemMessage: config.systemMessage,
            toolNames: config.toolNames,
        };
        this.sessionConfigs.set(sessionId, fullConfig);

        // CMS: create with is_system = true
        await this._catalog.createSession(sessionId, {
            model: resolved.model,
            reasoningEffort: resolved.reasoning ?? undefined,
            contextTier: resolved.context ?? undefined,
            modelResolutionSource: resolved.source,
            isSystem: true,
            // A system root resolves its binding deliberately (never an implicit default); none refuses the create.
            ...requireSystemRootBinding(),
        });
        await this._catalog.recordEvents(sessionId, [{
            eventType: "session.model_resolved",
            data: { model: resolved.model, source: resolved.source },
        }]).catch(() => {});

        // Set a fixed title immediately
        if (config.title) {
            await this._catalog.updateSession(sessionId, { title: config.title });
        }

        // System sessions are always Worker ('null'); seed cache so sends need 0 extra queries.
        this._noteKnownNullSandboxSession(sessionId);
        return new PilotSwarmSession(sessionId, this, config.onUserInputRequest);
    }

    /** Subscribe to durable events without resuming a conversation. Works for Workflow sessions too. */
    subscribeSessionEvents(sessionId: string, handler: SessionEventHandler): () => void {
        return this._sessionEventHandle(sessionId)._on(null, event => handler(event));
    }

    /** @internal A conversational handle and event-only subscribers use the same poll and cursor. */
    _sessionEventHandle(sessionId: string, session?: PilotSwarmSession): PilotSwarmSession {
        let handle = this.sessionEventHandles.get(sessionId);
        if (!handle) {
            handle = session ?? new PilotSwarmSession(sessionId, this);
            this.sessionEventHandles.set(sessionId, handle);
        }
        return handle;
    }

    /** @internal Whether a live pg_notify event wake bridge is currently connected. */
    _isLiveEventWakeConnected(): boolean {
        return this.liveEventWakeConnected;
    }

    /** @internal Wake a subscribed session handle immediately after a pg_notify session.events signal. */
    _notifySessionEvent(sessionId: string, maxSeq?: number | null): void {
        if (!sessionId) return;
        const handle = this.sessionEventHandles.get(sessionId);
        if (!handle) return;
        handle._wake(typeof maxSeq === "number" && Number.isFinite(maxSeq) ? maxSeq : null);
    }

    /**
     * @internal Toggle live pg_notify wake availability.
     * Connected handles drop to a 5,000 ms safety fallback poll and wake
     * immediately on reconnect (`false -> true`) to recover any events
     * committed while the LISTEN socket was down.
     */
    _setLiveEventWakeConnected(connected: boolean): void {
        const next = Boolean(connected);
        const reconnected = !this.liveEventWakeConnected && next;
        this.liveEventWakeConnected = next;
        for (const handle of this.sessionEventHandles.values()) {
            handle._onLiveEventWakeConnectionChanged(next, reconnected);
        }
    }

    async resumeSession(sessionId: string, config?: ManagedSessionConfig & {
        onUserInputRequest?: UserInputHandler;
        /** The owner or same-tree session authorizing a handle on an identity session. */
        identityAccess?: IdentityAccess;
    }): Promise<PilotSwarmSession> {
        // The handle sends and enqueues; an identity session gives one only to its owner or its own tree.
        await checkSessionInteraction(this._catalog as any, { access: config?.identityAccess }, sessionId, { action: "Resume session", kind: "resume", sharedWrite: true });
        if (config) {
            const { identityAccess: _identityAccess, ...rest } = config;
            config = rest as typeof config;
        }
        const persisted = await this._catalog.getSession(sessionId).catch(() => null);
        if (persisted?.sessionKind === "workflow") {
            throw Object.assign(
                new Error(`Session ${sessionId} is a workflow session; it runs a workflow graph and has no conversation to resume.`),
                { code: "WORKFLOW_SESSION_NOT_CONVERSATIONAL", status: 409 },
            );
        }
        if (config) {
            this.sessionConfigs.set(sessionId, config);
        }
        const orchestrationId = `session-${sessionId}`;
        const cmsRow = await this._catalog.getSession(sessionId).catch(() => null);
        let shouldTreatAsActive = cmsRow?.orchestrationId === orchestrationId && cmsRow?.state !== "pending";

        // Best-effort pre-seed of live status and cursor state on resume. Every
        // send() and sendAndWait() strictly resyncs cursors via _syncTurnCursors()
        // before enqueueing, so a failed read here cannot return a stale reply.
        try {
            const [instanceInfo, orchStatus] = await Promise.all([
                this.duroxideClient!.getInstanceInfo(orchestrationId),
                this.duroxideClient!.getStatus(orchestrationId),
            ]);
            shouldTreatAsActive = instanceInfo?.status && instanceInfo.status !== "Unknown";
            if (orchStatus.customStatusVersion) {
                this.lastSeenStatusVersion.set(orchestrationId, orchStatus.customStatusVersion);
            }
            if (orchStatus.customStatus) {
                const cs = typeof orchStatus.customStatus === "string"
                    ? JSON.parse(orchStatus.customStatus) : orchStatus.customStatus;
                if (cs.iteration != null) {
                    this.lastSeenIteration.set(orchestrationId, cs.iteration);
                }
                if (cs.responseVersion != null) {
                    this.lastSeenResponseVersion.set(orchestrationId, cs.responseVersion);
                }
            }
        } catch {
            // Best-effort: a pending session has no instance yet (getInstanceInfo
            // throws not-found), and send()/sendAndWait() resync cursors strictly.
        }

        if (shouldTreatAsActive) {
            this.activeOrchestrations.set(sessionId, orchestrationId);
        } else {
            this.activeOrchestrations.delete(sessionId);
        }

        // Seed the Worker cache from the session row resumeSession ALREADY read, so the
        // first send()/sendEvent() after resume costs 0 extra CMS queries.
        const resumedRow = cmsRow ?? persisted;
        if (resumedRow?.toolsSandboxKind === "null" || resumedRow?.toolsSandbox?.kind === "null") {
            this._noteKnownNullSandboxSession(sessionId);
        }

        return new PilotSwarmSession(sessionId, this, config?.onUserInputRequest, resumedRow?.toolsSandbox ?? null);
    }

    private async _syncTurnCursors(orchestrationId: string, signal?: AbortSignal): Promise<void> {
        if (!this.duroxideClient || typeof this.duroxideClient.getStatus !== "function") return;
        const abortMessage = `PilotSwarmClient sync aborted (${orchestrationId})`;
        throwIfAborted(signal, abortMessage);

        // duroxide getStatus() returns { status: "NotFound", customStatusVersion: 0 }
        // for a new session without throwing, so zero cursors are recorded normally.
        // Thrown errors indicate real read failures: retry briefly, then rethrow
        // so send()/sendAndWait() fail before enqueueing the prompt.
        let orchStatus: any;
        for (let attempt = 0; ; attempt++) {
            const duroxideClient = this.duroxideClient;
            if (!duroxideClient || typeof duroxideClient.getStatus !== "function") {
                throwIfAborted(signal, abortMessage);
                throw new Error(`PilotSwarmClient stopped while syncing turn cursors (${orchestrationId})`);
            }
            try {
                orchStatus = await duroxideClient.getStatus(orchestrationId);
                if (!orchStatus || typeof orchStatus !== "object") {
                    throw new Error(`Invalid orchestration status for ${orchestrationId}`);
                }
                break;
            } catch (err) {
                throwIfAborted(signal, abortMessage);
                if (attempt >= SYNC_TURN_CURSORS_RETRY_DELAYS_MS.length) {
                    throw err;
                }
                await sleepWithAbort(SYNC_TURN_CURSORS_RETRY_DELAYS_MS[attempt], signal, abortMessage);
            }
        }

        throwIfAborted(signal, abortMessage);
        const customStatus = orchStatus.customStatus
            ? (typeof orchStatus.customStatus === "string" ? JSON.parse(orchStatus.customStatus) : orchStatus.customStatus)
            : null;
        this.lastSeenStatusVersion.set(orchestrationId, Number(orchStatus.customStatusVersion) || 0);
        this.lastSeenIteration.set(
            orchestrationId,
            typeof customStatus?.iteration === "number" ? customStatus.iteration : -1,
        );
        this.lastSeenResponseVersion.set(
            orchestrationId,
            Number(customStatus?.responseVersion) || 0,
        );
    }

    async listSessions(): Promise<PilotSwarmSessionInfo[]> {
        // Stage 2.2: an agent's test bench is never listed (test-bench.ts).
        const rows = (await this._catalog.listSessions()).filter(row => !isWorkflowTestBench(row));
        for (const row of rows) {
            if (row.toolsSandboxKind === "null" || row.toolsSandbox?.kind === "null") {
                this._noteKnownNullSandboxSession(row.sessionId);
            }
        }
        return rows.map(row => Object.defineProperty({
            sessionId: row.sessionId,
            sessionKind: row.sessionKind ?? "agent",
            status: (row.state as PilotSwarmSessionStatus) ?? "pending",
            title: row.title ?? undefined,
            owner: row.owner ?? undefined,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            iterations: row.currentIteration,
            error: row.lastError ?? undefined,
            parentSessionId: row.parentSessionId ?? undefined,
            isSystem: row.isSystem || undefined,
            agentId: row.agentId ?? undefined,
            splash: row.splash ?? undefined,
            splashMobile: row.splashMobile ?? undefined,
            viewerGroupId: row.groupId ?? undefined,
            shortSummary: row.shortSummary ?? undefined,
            summaryState: row.summaryState ?? undefined,
            summaryUpdatedAt: row.summaryUpdatedAt ?? undefined,
            rootSessionId: row.rootSessionId ?? row.sessionId,
            identityMode: rowCompatIdentityMode(row),
        } as PilotSwarmSessionInfo, SESSION_IDENTITY_ROW, {
            // The stored name and binding, for the identity filter only (a hidden symbol: never serialized or copied).
            value: Object.freeze({ identityId: row.identityId ?? null, binding: row.identityBinding ?? null, identity: row.identity ?? null }),
            enumerable: false,
        }));
    }

    /** @internal Refuse execution on detached or revoked managed sandbox memberships. */
    async _assertSessionNotDetached(sessionId: string): Promise<void> {
        // Worker (`{ kind: "null" }`) sessions are immutable for their lifetime and
        // can never be detached from a sandbox -> 0 extra DB round trips per send/sendEvent.
        if (this._knownNullSandboxSessions?.has(sessionId)) return;
        if (!this._catalog || typeof this._catalog.requireSessionSandboxBinding !== "function") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session catalog cannot verify sandbox binding for session "${sessionId}".`,
            });
        }
        const binding = await this._catalog.requireSessionSandboxBinding(sessionId);
        if (binding.kind === "null") {
            this._noteKnownNullSandboxSession(sessionId);
            return;
        }
        // A soft-deleted managed session (revocationReason === "deleted") defers to the
        // deleted-session path rather than masquerading as SANDBOX_DETACHED.
        if (binding.membershipState === "detached"
            || (binding.membershipState === "revoked" && binding.revocationReason !== "deleted")) {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: "This session was detached from its sandbox and cannot run commands or return to Worker.",
            });
        }
    }

    async deleteSession(sessionId: string, options: { identityAccess?: IdentityAccess } = {}): Promise<void> {
        await checkSessionInteraction(this._catalog as any, { access: options.identityAccess }, sessionId, { action: "Delete session", kind: "control" });
        await this._deleteSession(sessionId);
    }

    /** @internal A handle's own delete: the handle was authorized when it was created or resumed. */
    async _deleteSessionAuthorized(sessionId: string): Promise<void> {
        await this._deleteSession(sessionId);
    }

    /**
     * @internal
     * Delete a session and its descendants, with no identity check: callers check access first.
     * When `skipSelfOrchestrationCancel` is true (used by a session's own orchestration delete
     * activity in 1.0.88+), descendants are still cancelled via Duroxide, while the target
     * session's own orchestration is left to commit its command response and return
     * `"deleted"` itself.
     */
    async _deleteSession(
        sessionId: string,
        opts?: { skipSelfOrchestrationCancel?: boolean },
    ): Promise<void> {
        // Guard: refuse to delete system sessions (CMS will also throw)
        const session = await this._catalog.getSession(sessionId);
        if (session?.isSystem) {
            throw systemSessionProtectedError("delete");
        }

        // Cascade to descendants. Enumerate BEFORE deleting the target: the
        // descendant walk skips soft-deleted rows, so once the target row is
        // gone its subtree is unreachable from any ancestor (orphaned).
        let descendants: string[] = [];
        try {
            descendants = await this._catalog.getDescendantSessionIds(sessionId);
        } catch (err) {
            console.error(`[PilotSwarmClient] descendant enumeration failed for ${sessionId}:`, err);
        }
        const visited = new Set<string>();
        for (const descendantId of descendants) {
            try {
                await this._deleteOneSession(descendantId, visited);
            } catch (err) {
                // Non-fatal (e.g. a system/service descendant): keep going so
                // one refusal doesn't strand its siblings.
                console.error(`[PilotSwarmClient] failed to delete descendant ${descendantId} of ${sessionId}:`, err);
            }
        }

        await this._deleteOneSession(sessionId, visited, opts?.skipSelfOrchestrationCancel === true);
    }

    /**
     * Delete a single session row: CMS soft-delete, session-fact cleanup,
     * best-effort duroxide cancel. For a Workflow session, soft-deletes it first
     * (blocking any in-flight spawn) and scans direct child Workflows and bare
     * claims before cancelling the controller.
     */
    private async _deleteOneSession(
        sessionId: string,
        visited: Set<string> = new Set(),
        skipOrchestrationCancel = false,
    ): Promise<void> {
        if (visited.has(sessionId)) return;
        visited.add(sessionId);
        const existing = await this._catalog.getSession(sessionId);
        this.sessionConfigs.delete(sessionId);
        this.parentSessionIds.delete(sessionId);
        this.nestingLevels.delete(sessionId);

        // CMS: soft-delete (source of truth)
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Delete
        await this._catalog.softDeleteSession(sessionId);
        this.sessionEventHandles.get(sessionId)?._closeEventSubscriptions();
        this.sessionEventHandles.delete(sessionId);

        if (existing?.sessionKind === "workflow") {
            const wfStore = this._catalog.workflowStore?.();
            if (wfStore) {
                const postChildren = await wfStore.listChildWorkflows(sessionId, { includeDeleted: false });
                const postBare = await wfStore.listBareChildWorkflowClaims(sessionId);
                for (const childId of [...postChildren.map(c => c.workflowSessionId), ...postBare]) {
                    const nested = await this._catalog.getDescendantSessionIds(childId);
                    for (const nid of nested) {
                        if (!visited.has(nid)) await this._deleteOneSession(nid, visited);
                    }
                    if (!visited.has(childId)) await this._deleteOneSession(childId, visited);
                }
            }
        }

        if (this._factStore) {
            try {
                await this._factStore.deleteSessionFactsForSession(sessionId);
            } catch (err) {
                console.error(`[PilotSwarmClient] session fact cleanup failed for ${sessionId}:`, err);
            }
        }

        // Duroxide: cancel orchestration (best effort), unless this session's
        // own orchestration is completing a graceful delete.
        const orchestrationId = `session-${sessionId}`;
        if (!skipOrchestrationCancel && this.duroxideClient) {
            try {
                await this.duroxideClient.cancelInstance(orchestrationId, "Session deleted");
            } catch {}
        }
        this.activeOrchestrations.delete(sessionId);
    }

    /**
     * Cancel one or more queued (durable) pending messages for a session by
     * their UI-generated client message ids. Convenience wrapper around
     * `PilotSwarmSession.cancelPendingMessage`.
     */
    async cancelPendingMessage(sessionId: string, clientMessageIds: string[], options: { identityAccess?: IdentityAccess } = {}): Promise<void> {
        const ids = (clientMessageIds || []).filter((id): id is string => typeof id === "string" && Boolean(id));
        if (ids.length === 0) return;
        await checkSessionInteraction(this._catalog as any, { access: options.identityAccess }, sessionId, { action: "Cancel pending message", kind: "control", sharedWrite: true });
        if (!this.duroxideClient) return;
        const orchestrationId = `session-${sessionId}`;
        await enqueueGuardedSessionEvent({
            duroxideClient: this.duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchestrationId,
            queueName: "messages",
            payload: JSON.stringify({ cancelPending: ids }),
            sessionId,
            beforeSend: () => this._assertOrchestrationVersionSupported(orchestrationId, sessionId, "cancelPendingMessage"),
        });
    }

    // ─── Lifecycle ───────────────────────────────────────────

    async start(): Promise<void> {
        if (this.started) return;
        const store = this.config.store;
        const storage = resolveStorageConfig({ options: this.config });
        const runtimeStorageProvider = getRuntimeStorageProvider(storage.runtime.provider);
        const _trace = this.config.traceWriter ?? (() => {});
        const startedAt = Date.now();
        const trace = (message: string) => _trace(`[+${Date.now() - startedAt}ms] ${message}`);

        // CMS + facts may use a separate URL when running with AAD/MI
        // (passwordless URL whose `user@` segment is the federated UAMI's
        // display name). Defaults to `store` for the legacy
        // connection-string path. The duroxide orchestration store
        // honours the same MI switch via duroxide-node's native Entra
        // path; CMS/facts go through the pg-pool factory using
        // `DefaultAzureCredential`.
        // Create duroxide client
        let provider: any;
        if (store === "sqlite::memory:") provider = SqliteProvider.inMemory();
        else if (store.startsWith("sqlite://")) provider = SqliteProvider.open(store);
        else if (storage.duroxide.url.startsWith("postgres://") || storage.duroxide.url.startsWith("postgresql://")) {
            trace("[client] duroxide provider connect start...");
            provider = await getDuroxideStorageProvider(storage.duroxide.provider).createDuroxideProvider(storage.duroxide);
            trace("[client] duroxide provider connect done");
        } else {
            throw new Error(`Unsupported duroxide store URL: ${storage.duroxide.url}`);
        }
        this.duroxideClient = new Client(provider);

        // Create CMS catalog
        trace("[client] CMS create start...");
        this._catalog = await runtimeStorageProvider.createSessionCatalog(storage.runtime);
        trace("[client] CMS initialize start...");
        await this._catalog.initialize();
        trace("[client] CMS initialize done");
        await startToolsSandboxProviders(this._toolsSandboxProviders, this._catalog);
        this._modelProviderTypes = loadModelProviderTypes(this.config.modelProvidersPath);

        trace("[client] facts create start...");
        this._factStore = await runtimeStorageProvider.createFactStore(storage.runtime);
        await this._factStore.initialize();
        trace("[client] facts initialize done");

        this.started = true;
        trace("[client] start complete");
    }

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

    /** @internal Per-request Decision admission callbacks sharing one shared-credential read and one default read. */
    _workflowDecisionAdmission(): {
        decisionCapability: () => Promise<ClusterDecisionCapability>;
        resolveDecisionProviderBindings: (models: string[]) => Promise<Record<string, RuntimeDecisionProviderBinding | null>>;
    } {
        const loadCredentials = this._workflowSharedCredentialsLoader();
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
            decisionCapability: this._workflowDecisionCapability(loadCredentials, loadDefault),
            resolveDecisionProviderBindings: this._workflowDecisionProviderBindings(loadCredentials),
        };
    }

    /** @internal Fresh Cluster Decision capability for Workflow save and Start admission. */
    _workflowDecisionCapability(
        loadCredentials?: () => Promise<ProviderCredential[]>,
        loadDefault?: () => ReturnType<ProviderStore["getClusterDecisionDefault"]>,
    ): () => Promise<ClusterDecisionCapability> {
        return async () => {
            const store = this._catalog?.providers;
            if (!store || !this._modelProviderTypes) {
                return { available: false, defaultModel: null, models: [], reason: "no_cluster_decision_default" };
            }
            const readCredentials = loadCredentials ?? this._workflowSharedCredentialsLoader();
            const readDefault = loadDefault ?? (() => store.getClusterDecisionDefault());
            const [credentials, configured] = await Promise.all([readCredentials(), readDefault()]);
            return resolveClusterDecisionCapability(this._modelProviderTypes, credentials, configured);
        };
    }

    /** @internal Pin shared Decision models to their CMS provider incarnation at Workflow Start. */
    _workflowDecisionProviderBindings(
        loadCredentials?: () => Promise<ProviderCredential[]>,
    ): (models: string[]) => Promise<Record<string, RuntimeDecisionProviderBinding | null>> {
        return async models => {
            const store = this._catalog?.providers;
            if (!store || !this._modelProviderTypes) return Object.fromEntries(models.map(model => [model, null]));
            const readCredentials = loadCredentials ?? this._workflowSharedCredentialsLoader();
            const credentials = await readCredentials();
            return Object.fromEntries(models.map(model => [model,
                resolveRuntimeDecisionProviderBinding(this._modelProviderTypes, credentials, model)]));
        };
    }

    /**
     * @internal OF-S2-7: whether `owner`, the owner of the session that owns a Workflow (its agent nodes spend as them), may use an
     * agent node's chosen model, as a session created for them would resolve it (their eligible providers), with an explicit
     * effort or tier the model lists (OF7-R6): null when they may, else the reason in words. A client that reads no model
     * catalog cannot check, so it refuses (fail closed). Review D6: resolved exactly as the node's spawn resolves its session
     * (createSession: the owner's eligible providers, never the system's), so a choice that passes here does not fail there.
     */
    _workflowAgentModelCheck(): (choice: { model: string; reasoningEffort?: string; contextTier?: string }, owner: SessionOwnerInfo | null) => Promise<string | null> {
        return async (choice, owner) => {
            try {
                const resolved = await this._resolveCreationModel({ model: choice.model,
                    ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort as ManagedSessionConfig["reasoningEffort"] } : {}),
                    ...(choice.contextTier ? { contextTier: choice.contextTier as ManagedSessionConfig["contextTier"] } : {}),
                    owner }, false, { strictExplicitSettings: true });
                return resolved ? null : "this deployment has no model catalog to check it against.";
            } catch (error: any) {
                return String(error?.message || error);
            }
        };
    }

    private async _resolveCreationModel(
        config: Pick<ManagedSessionConfig, "model" | "reasoningEffort" | "contextTier"> & { owner?: SessionOwnerInfo | null },
        system: boolean,
        options: { strictExplicitSettings?: boolean } = {},
    ): Promise<RuntimeModelSelection | null> {
        const store = this._catalog?.providers;
        if (!store) return null;
        if (!this._modelProviderTypes) {
            throw new Error("No provider type catalog is available; refusing to create an unstamped session.");
        }
        const actor = system ? null : await store.lookupUserId(config.owner ?? null);
        const [defaults, credentials] = await Promise.all([
            store.getDefaults(actor),
            store.allCredentials(),
        ]);
        const override = system ? [] : [
            { tuple: defaults.mine, source: "user_default" as const },
            { tuple: defaults.cluster, source: "cluster_default" as const },
        ];
        const systemDefaults = system
            ? [{ tuple: defaults.system, source: "system_default" as const }]
            : override;
        return resolveRuntimeModelSelection(this._modelProviderTypes, credentials, {
            requestedModel: config.model,
            requestedReasoning: config.reasoningEffort,
            requestedContext: config.contextTier,
            defaults: systemDefaults,
            eligible: system
                ? (provider) => provider.class === "shared" || provider.systemUseEnabled === true
                : (provider) => provider.class === "shared" || (actor !== null && provider.ownerUserId === actor),
            ...(options.strictExplicitSettings ? { strictExplicitSettings: true } : {}),
        });
    }

    /**
     * @internal Start this client on a worker's own duroxide provider, session catalog and fact store instead of opening
     * its own (batch 7, n-5). A worker's activities and turns make a client per call or per turn; each start() opened a
     * duroxide pool, a catalog pool and a facts pool of its own (and ran the catalog's and facts' initialization), so one
     * status turn (two read_workflow calls, list_sessions, and the parent's listChildSessions) opened 13 or more extra
     * connections at once. Started this way it opens none, its queries share the worker's bounded pools, and stop()
     * leaves them open. The worker initialized them already.
     */
    async _startOnShared(shared: { provider: any; catalog: SessionCatalog; factStore: FactStore; toolsSandboxProviders?: ToolsSandboxProviderRegistry }): Promise<void> {
        if (this.started) return;
        // Those of the lender have their storage. This client's own ones would never get one.
        if (shared.toolsSandboxProviders) this._toolsSandboxProviders = shared.toolsSandboxProviders;
        this.duroxideClient = new Client(shared.provider);
        this._catalog = shared.catalog;
        this._factStore = shared.factStore;
        this._modelProviderTypes = loadModelProviderTypes(this.config.modelProvidersPath);
        this.borrowedStorage = true;
        this.started = true;
    }

    async stop(): Promise<void> {
        for (const handle of this.sessionEventHandles.values()) handle._closeEventSubscriptions();
        this.sessionEventHandles.clear();
        for (const controller of [...this.activeWaitControllers]) {
            controller.abort(createAbortError("PilotSwarmClient stopped"));
        }
        await Promise.allSettled([...this.activeWaitPromises]);

        // A worker's own storage (_startOnShared) is the worker's to close.
        if (this._factStore && !this.borrowedStorage) {
            try { await this._factStore.close(); } catch {}
        }
        this._factStore = null;
        if (this._catalog && !this.borrowedStorage) {
            try { await this._catalog.close(); } catch {}
        }
        this.duroxideClient = null;
        this.started = false;
    }

    // ─── Internal ────────────────────────────────────────────

    /**
     * Creation and first send may land on different API processes. Restore the
     * child boundary from durable lineage before starting an orchestration;
     * otherwise the child silently becomes a root with a reset nesting budget.
     */
    private async _restoreLineageForStart(
        sessionId: string,
        row: SessionRow | null,
        bootstrapNestingLevel?: unknown,
    ): Promise<{ parentSessionId?: string; nestingLevel: number }> {
        const invalid = (detail: string) => Object.assign(
            new Error(`Cannot restore session lineage for "${sessionId}": ${detail}`),
            { code: "SESSION_LINEAGE_INVALID" },
        );
        if (!row) throw invalid("the session is missing from the catalog.");
        const parentSessionId = row.parentSessionId || undefined;
        const visited = new Set([sessionId]);
        let current = row;
        let depth = 0;
        while (current.parentSessionId) {
            const parentId = current.parentSessionId;
            if (visited.has(parentId)) throw invalid(`a parent cycle includes "${parentId}".`);
            if (depth >= MAX_SESSION_LINEAGE_HOPS) throw invalid(`the parent chain exceeds ${MAX_SESSION_LINEAGE_HOPS} hops.`);
            visited.add(parentId);
            const parent = await this._catalog.getSession(parentId);
            if (!parent) throw invalid(`parent session "${parentId}" is missing from the catalog.`);
            current = parent;
            depth++;
        }
        // Logical depth can differ from physical ancestry (managed system
        // sessions start their own delegation budget). Preserve an explicit
        // create depth across processes; older rows fall back to ancestry.
        if (bootstrapNestingLevel !== undefined
            && (typeof bootstrapNestingLevel !== "number" || !Number.isSafeInteger(bootstrapNestingLevel) || bootstrapNestingLevel < 0)) {
            throw invalid("the stored bootstrap nesting level must be a non-negative integer.");
        }
        const nestingLevel = this.nestingLevels.get(sessionId) ?? bootstrapNestingLevel ?? depth;
        if (!Number.isSafeInteger(nestingLevel) || nestingLevel < 0) {
            throw invalid("the explicit nesting level must be a non-negative integer.");
        }
        if (parentSessionId) this.parentSessionIds.set(sessionId, parentSessionId);
        else this.parentSessionIds.delete(sessionId);
        this.nestingLevels.set(sessionId, nestingLevel);
        return { parentSessionId, nestingLevel };
    }

    /** @internal — ensure orchestration exists, update CMS, enqueue prompt. */
    private async _ensureOrchestrationAndSend(
        sessionId: string,
        prompt: string,
        opts?: { bootstrap?: boolean; requiredTool?: string; clientMessageIds?: string[]; sender?: MessageSender; attachments?: PromptAttachmentRef[] },
    ): Promise<string> {
        if (!this.duroxideClient) throw new Error("Not started.");
        const orchestrationId = `session-${sessionId}`;
        const cmsRow = await this._catalog.getSession(sessionId);
        const knownSessionMarker =
            cmsRow && Object.prototype.hasOwnProperty.call(cmsRow, "systemRef")
                ? (cmsRow.systemRef ?? null)
                : undefined;
        // Refuse marked system workflows before any orchestration start, catalog write, or enqueue.
        await assertGuardedSessionEventAllowed({
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchestrationId,
            sessionId,
            ...(knownSessionMarker !== undefined ? { knownSessionMarker } : {}),
        });
        // A workflow agent state's subtree takes no human prompts (design 03, R13): refused before anything is queued or
        // started. An agent-stamped prompt (a spawn's bootstrap, a workflow's first prompt) passes.
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "prompt", opts?.sender);
        const _trace = this.config.traceWriter ?? (() => {});
        const startedAt = Date.now();
        const trace = (message: string) => _trace(`[+${Date.now() - startedAt}ms] ${message}`);

        const fullConfig = this.sessionConfigs.get(sessionId);

        // The start config is a FIELD-LEVEL merge, durable under explicit:
        //
        //   base:      the creation config persisted on the catalog row at
        //              create (migration 0072) — the durable truth, readable
        //              on ANY process. Starting from an empty base is exactly
        //              the bug that ran every API-created agent session
        //              without its agent.
        //   overrides: the in-memory map entry, when THIS process has one —
        //              either the create it ran, or an explicit
        //              resumeSession(config). Only fields the caller actually
        //              SET override (the JSON round-trip strips undefined),
        //              so a partial resume — say tools alone, to re-attach
        //              handlers — inherits the binding, system message and
        //              tool names from the row instead of clobbering them
        //              with absence. Entry-level replace was the old rule,
        //              and a partial resume before the first message silently
        //              erased the creation config under it.
        //
        // No fallbackWaitThreshold in the override projection: an unset
        // waitThreshold must inherit the row's creation-time value, not this
        // process's default. The default applies only if neither side set it.
        let serializableConfig: SerializableSessionConfig | undefined;
        let bootstrapNestingLevel: unknown;

        trace(`[client] ensureOrchestrationAndSend start session=${sessionId} active=${this.activeOrchestrations.has(sessionId)}`);

        {
            const stored = this._catalog.getSessionCreationConfig
                ? await this._catalog.getSessionCreationConfig(sessionId).catch(error => {
                    // Missing legacy metadata is supported; an unreadable start
                    // record cannot silently reset a persisted delegation budget.
                    if (!this.activeOrchestrations.has(sessionId)) throw error;
                    return null;
                })
                : null;
            // A workflow session (live or deleted) owns session-<id> for its
            // workflow controller; a conversation turn never starts or enqueues there.
            if (cmsRow?.sessionKind === "workflow" || stored?.workflow) {
                throw workflowNotConversationalError(sessionId);
            }
            const { bootstrapNestingLevel: storedDepth, ...storedSessionConfig } = stored ?? {};
            bootstrapNestingLevel = storedDepth;
            if (stored && !fullConfig) {
                trace(`[client] creation config restored from catalog row (in-memory config miss)`);
            }
            const overrides: Partial<SerializableSessionConfig> = fullConfig
                ? JSON.parse(JSON.stringify(projectSerializableSessionConfig(fullConfig, undefined)))
                : {};
            const merged: SerializableSessionConfig = {
                ...(storedSessionConfig as SerializableSessionConfig),
                ...overrides,
            };
            // A partial resume may explicitly replace root tool additions before
            // the first message, while retaining its durable named binding.
            if ((merged.boundAgentName || merged.namedAgentToolAdditions !== undefined) && !cmsRow?.parentSessionId && fullConfig
                && fullConfig.namedAgentToolAdditions === undefined
                && (fullConfig.toolNames !== undefined || fullConfig.tools !== undefined)) {
                merged.namedAgentToolAdditions = overrides.toolNames ?? [];
            }
            if (merged.waitThreshold == null) merged.waitThreshold = this.config.waitThreshold;
            serializableConfig = merged;
            // A pre-0072 row with no map entry still starts minimal; the
            // worker-side bound-agent backfill remains the safety net there.
        }
        // The CMS row's is_system flag is authoritative and durable; the
        // in-memory systemSessions set is not — a worker restart empties it,
        // and a resumed managed system agent (a deterministic system child,
        // reused not re-created) is never re-added. Without adopting the row
        // here, a resumed system session's orchestration input loses isSystem,
        // so the children it spawns come out non-system and cannot resolve the
        // admin-stored System GitHub Copilot key (the parent still resolves it
        // via its own row, which is why only the sub-agents fail).
        // Boundary 2: fail fast before any CMS mutation or enqueue if this
        // session's existing Duroxide instance runs a retired orchestration
        // version (1.0.26..1.0.81). Fails open only on NotFound / transient
        // read errors so brand-new starts are unaffected.
        await this._assertOrchestrationVersionSupported(orchestrationId, sessionId, "send");

        if (cmsRow?.isSystem) this.systemSessions.add(sessionId);
        if (
            (cmsRow?.state === "completed" || cmsRow?.state === "cancelled")
            && cmsRow.parentSessionId
            && !cmsRow.isSystem
        ) {
            throw new Error(
                `Session ${sessionId.slice(0, 8)} is a terminal orchestration and cannot accept new messages.`,
            );
        }
        if (cmsRow && (cmsRow.state === "failed" || cmsRow.state === "error" || cmsRow.state === "cancelled")) {
            const info = await this._getSessionInfo(sessionId).catch(() => null);
            if (info?.status === "failed" || info?.status === "cancelled") {
                throw new Error(
                    `Session ${sessionId.slice(0, 8)} is a terminal orchestration and cannot accept new messages.`,
                );
            }
        }

        // Review G1 backstop: duroxide ignores a start for an instance that exists and drops what is queued to one that
        // has ended, so a send to an ended orchestration would vanish. Refused in words instead, also when this client
        // started it itself; a status read that fails is not a refusal (as the management client's live check).
        const existing = await Promise.resolve().then(() => this.duroxideClient.getStatus(orchestrationId)).then((info: any) => info?.status, () => undefined);
        if (isEndedOrchestration(existing)) {
            this.activeOrchestrations.delete(sessionId);
            throw new Error(
                `Session ${sessionId.slice(0, 8)} is a terminal orchestration and cannot accept new messages.`,
            );
        }

        if (!this.activeOrchestrations.has(sessionId)) {
            const { parentSessionId, nestingLevel } = await this._restoreLineageForStart(sessionId, cmsRow, bootstrapNestingLevel);
            // Explicit local identity keeps its precedence; another process
            // reconstructs the named agent's startup contract from the row.
            const agentId = this.sessionAgentIds.get(sessionId) ?? cmsRow?.agentId;
            const startVersion = this.sessionStartVersion ?? DURABLE_SESSION_LATEST_VERSION;
            const input: OrchestrationInput = {
                sessionId,
                config: serializableConfig,
                sourceOrchestrationVersion: startVersion,
                iteration: 0,
                // Client-created sessions are always durable. The worker's
                // configured session store determines how that durability is
                // backed (blob storage or local filesystem state).
                blobEnabled: true,
                dehydrateThreshold: this.config.dehydrateThreshold ?? 29,
                // Lifecycle protocol: the idle timer is the affinity hold
                // window (fire = GUID rotation, not dehydrate) — 30 min.
                idleTimeout: parentSessionId ? -1 : (this.config.dehydrateOnIdle ?? 1_800),
                inputGracePeriod: parentSessionId ? -1 : (this.config.dehydrateOnInputRequired ?? 30),
                checkpointInterval: this.config.checkpointInterval ?? -1,
                rehydrationMessage: this.config.rehydrationMessage,
                ...(parentSessionId ? { parentSessionId } : {}),
                ...(nestingLevel != null ? { nestingLevel } : {}),
                ...(this.systemSessions.has(sessionId) ? { isSystem: true } : {}),
                ...(agentId ? { agentId } : {}),
                ...(this._sessionPolicy ? { sessionPolicy: this._sessionPolicy } : {}),
                ...(this._allowedAgentNames.length > 0 ? { allowedAgentNames: this._allowedAgentNames } : {}),
            };
            const startAt = Date.now();
            await this.duroxideClient.startOrchestrationVersioned(
                orchestrationId,
                DURABLE_SESSION_ORCHESTRATION_NAME,
                input,
                startVersion,
            );
            this.activeOrchestrations.set(sessionId, orchestrationId);
            trace(`[client] startOrchestrationVersioned done (${Date.now() - startAt}ms)`);
        }

        // CMS: update state + orchestration ID
        const updateAt = Date.now();
        await this._catalog.updateSession(sessionId, {
            orchestrationId,
            state: "running",
            lastError: null,
            waitReason: null,
            lastActiveAt: new Date(),
        });
        trace(`[client] updateSession running done (${Date.now() - updateAt}ms)`);

        const enqueueAt = Date.now();
        await enqueueGuardedSessionEvent({
            duroxideClient: this.duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchestrationId,
            queueName: "messages",
            payload: JSON.stringify({
                prompt,
                ...(opts?.bootstrap ? { bootstrap: true } : {}),
                ...(opts?.requiredTool ? { requiredTool: opts.requiredTool } : {}),
                ...(opts?.clientMessageIds && opts.clientMessageIds.length > 0
                    ? { clientMessageIds: opts.clientMessageIds }
                    : {}),
                ...(() => {
                    const sender = normalizeMessageSender(opts?.sender);
                    return sender ? { sender } : {};
                })(),
                ...(() => {
                    const attachments = sanitizePromptAttachmentRefs(opts?.attachments);
                    return attachments.length > 0 ? { attachments } : {};
                })(),
            }),
            sessionId,
            ...(knownSessionMarker !== undefined ? { knownSessionMarker } : {}),
        });
        trace(`[client] enqueueEvent done (${Date.now() - enqueueAt}ms bootstrap=${opts?.bootstrap === true})`);
        trace("[client] ensureOrchestrationAndSend complete");

        return orchestrationId;
    }

    /** @internal */
    async _startAndWait(
        sessionId: string,
        prompt: string,
        onUserInput: UserInputHandler | undefined,
        timeout?: number,
        onIntermediateContent?: (content: string) => void,
        opts?: { bootstrap?: boolean; signal?: AbortSignal; requiredTool?: string },
    ): Promise<string | undefined> {
        // A cached handle may have sent fire-and-forget turns whose responses
        // nobody observed. Snapshot the durable cursors immediately before this
        // prompt so sendAndWait cannot return one of those earlier responses.
        await this._syncTurnCursors(`session-${sessionId}`, opts?.signal);
        const orchestrationId = await this._ensureOrchestrationAndSend(sessionId, prompt, opts);

        return this._waitForTurnResult(
            orchestrationId,
            sessionId,
            onUserInput,
            timeout ?? 300_000,
            onIntermediateContent,
            opts?.signal,
        );
    }

    /** @internal */
    async _startTurn(
        sessionId: string,
        prompt: string,
        opts?: { bootstrap?: boolean; requiredTool?: string; clientMessageIds?: string[]; sender?: MessageSender; attachments?: PromptAttachmentRef[] },
    ): Promise<string> {
        // Match sendAndWait(): snapshot the durable response cursor before
        // enqueue so a following wait() cannot consume the prior turn.
        await this._syncTurnCursors(`session-${sessionId}`);
        return this._ensureOrchestrationAndSend(sessionId, prompt, opts);
    }

    /** @internal */
    async _raiseSignal(
        sessionId: string,
        name: string,
        opts?: RaiseSignalOptions,
    ): Promise<RaiseSignalReceipt> {
        const signalId = opts?.signalId ?? crypto.randomUUID();
        const { envelope } = buildSignalEnvelope({
            name,
            signalId,
            source: opts?.source ?? { kind: "api" },
            data: opts?.data,
            payloadRef: opts?.payloadRef,
            wake: opts?.wake === true,
        });

        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "event");

        const orchestrationId = `session-${sessionId}`;
        const cmsRow = await this._catalog.getSession(sessionId).catch(() => null);
        if (!cmsRow) {
            throw createSignalError("NOT_FOUND", 404, `Session ${sessionId.slice(0, 8)} was not found.`);
        }
        if ((cmsRow as any).serviceKind) {
            throw createSignalError("INVALID_SIGNAL", 409, `Session ${sessionId.slice(0, 8)} is a service session and cannot receive signals.`);
        }
        if (cmsRow.sessionKind === "workflow") {
            throw createSignalError("INVALID_SIGNAL", 409, `Session ${sessionId.slice(0, 8)} is a Workflow session and does not accept session signals.`);
        }
        await this._assertSessionNotDetached(sessionId);
        await assertSignalTarget(this._catalog, sessionId, "Raise signal");
        await this._assertOrchestrationVersionSupported(orchestrationId, sessionId, "raiseSignal");

        if (cmsRow.state === "failed" || cmsRow.state === "cancelled" || cmsRow.state === "completed") {
            throw createSignalError("SESSION_TERMINAL", 410, `Session ${sessionId.slice(0, 8)} is terminal (${cmsRow.state}) and cannot accept signals.`);
        }

        let existingStatus: string | undefined;
        try {
            existingStatus = (await this.duroxideClient.getStatus(orchestrationId))?.status;
        } catch {
            existingStatus = undefined;
        }
        if (existingStatus === "Completed" || existingStatus === "Failed" || existingStatus === "Terminated") {
            throw createSignalError("SESSION_TERMINAL", 410, `Session ${sessionId.slice(0, 8)} is terminal and cannot accept signals.`);
        }

        if (existingStatus === "Running") {
            const existingVersion = await this._readOrchestrationVersion(orchestrationId);
            if (existingVersion && !isSignalSupportedOrchestrationVersion(existingVersion)) {
                throw createSignalError(
                    "SIGNALS_UNSUPPORTED",
                    409,
                    `Session ${sessionId.slice(0, 8)} runs orchestration ${existingVersion}; durable signals require 1.0.89+.`,
                );
            }
        } else if (!this.activeOrchestrations.has(sessionId)) {
            const startVersion = this.sessionStartVersion ?? DURABLE_SESSION_LATEST_VERSION;
            if (!isSignalSupportedOrchestrationVersion(startVersion)) {
                throw createSignalError(
                    "SIGNALS_UNSUPPORTED",
                    409,
                    `Session ${sessionId.slice(0, 8)} is configured to start at orchestration ${startVersion}; durable signals require 1.0.89+.`,
                );
            }
            const serializableConfig: SerializableSessionConfig = {
                ...((this.sessionConfigs.get(sessionId) ?? {}) as SerializableSessionConfig),
                ...(cmsRow.toolsSandboxKind === "dedicated" ? savedFolders(await this._catalog.getSessionCreationConfig?.(sessionId)) : {}),
                ...(cmsRow.model ? { model: cmsRow.model } : {}),
                ...(cmsRow.reasoningEffort ? { reasoningEffort: cmsRow.reasoningEffort as any } : {}),
                ...(cmsRow.contextTier ? { contextTier: cmsRow.contextTier as any } : {}),
                ...(this.config.waitThreshold != null ? { waitThreshold: this.config.waitThreshold } : {}),
            };
            if (cmsRow.isSystem) this.systemSessions.add(sessionId);
            const { parentSessionId, nestingLevel } = await this._restoreLineageForStart(sessionId, cmsRow);
            const agentId = this.sessionAgentIds.get(sessionId) ?? cmsRow.agentId;
            const input: OrchestrationInput = {
                sessionId,
                config: serializableConfig,
                sourceOrchestrationVersion: startVersion,
                iteration: 0,
                blobEnabled: true,
                dehydrateThreshold: this.config.dehydrateThreshold ?? 29,
                idleTimeout: parentSessionId ? -1 : (this.config.dehydrateOnIdle ?? 1_800),
                inputGracePeriod: parentSessionId ? -1 : (this.config.dehydrateOnInputRequired ?? 30),
                checkpointInterval: this.config.checkpointInterval ?? -1,
                rehydrationMessage: this.config.rehydrationMessage,
                ...(parentSessionId ? { parentSessionId } : {}),
                ...(nestingLevel != null ? { nestingLevel } : {}),
                ...(this.systemSessions.has(sessionId) ? { isSystem: true } : {}),
                ...(agentId ? { agentId } : {}),
                ...(this._sessionPolicy ? { sessionPolicy: this._sessionPolicy } : {}),
                ...(this._allowedAgentNames.length > 0 ? { allowedAgentNames: this._allowedAgentNames } : {}),
            };
            await this.duroxideClient.startOrchestrationVersioned(
                orchestrationId,
                DURABLE_SESSION_ORCHESTRATION_NAME,
                input,
                startVersion,
            );
            this.activeOrchestrations.set(sessionId, orchestrationId);
            await this._catalog.updateSession(sessionId, {
                orchestrationId,
                ...(envelope.wake ? { state: "running" } : {}),
                lastActiveAt: new Date(),
            }).catch(() => {});
        }

        await enqueueGuardedSessionEvent({
            duroxideClient: this.duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchestrationId,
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

    /** @internal */
    _getDuroxideClient() {
        return this.duroxideClient;
    }

    /**
     * @internal Throws ORCHESTRATION_VERSION_RETIRED (409) when the existing
     * Duroxide instance runs a retired orchestration version. Fails open on
     * NotFound or transient read errors.
     */
    async _assertOrchestrationVersionSupported(
        orchestrationId: string,
        sessionId: string,
        operation: string,
    ): Promise<void> {
        const existingVersion = await this._readOrchestrationVersion(orchestrationId);
        if (isRetiredSessionOrchestrationVersion(existingVersion)) {
            throw retiredSessionOrchestrationError(existingVersion!, { sessionId, operation });
        }
    }

    /**
     * Best-effort lookup of an existing Duroxide instance's orchestrationVersion.
     * Returns null when the instance does not exist yet or on transient read errors.
     */
    private async _readOrchestrationVersion(orchestrationId: string): Promise<string | null> {
        if (!this.duroxideClient || typeof this.duroxideClient.getInstanceInfo !== "function") {
            return null;
        }
        try {
            const info = await this.duroxideClient.getInstanceInfo(orchestrationId);
            return extractSessionOrchestrationVersion(info);
        } catch {
            return null;
        }
    }

    /**
     * @internal Test-only: start this client's new sessions at a registered older version instead of the latest, as a
     * session of an earlier release runs (an upgrade test: a 1.0.82 session that continues as new into 1.0.83). Products never
     * call it: new sessions start at the latest version. A started session keeps its version until its continue-as-new.
     */
    _startSessionsAt(version: string): void {
        if (isRetiredSessionOrchestrationVersion(version)) {
            throw retiredSessionOrchestrationError(version, { operation: "startSession" });
        }
        if (!DURABLE_SESSION_ORCHESTRATION_REGISTRY.some(registration => registration.version === version)) {
            throw new Error(`New sessions start at a registered version (the latest is ${DURABLE_SESSION_LATEST_VERSION}); not at ${version}.`);
        }
        this.sessionStartVersion = version;
    }

    /** @internal */
    _getCatalog(): SessionCatalog {
        return this._catalog;
    }

    /** @internal The workflow store, when this catalog has one (the workflow human-input policy reads lineage from it). */
    _workflowStoreOrNull(): import("./workflow/store.js").WorkflowStore | null {
        return typeof this._catalog?.workflowStore === "function" ? this._catalog.workflowStore() : null;
    }

    /** @internal — exposed for PilotSwarmSession.wait() */
    async _waitForTurnResult_external(
        orchestrationId: string,
        sessionId: string,
        onUserInput: UserInputHandler | undefined,
        timeout: number,
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        return this._waitForTurnResult(orchestrationId, sessionId, onUserInput, timeout, undefined, signal);
    }

    private _createWaitSignal(externalSignal?: AbortSignal): {
        controller: AbortController;
        signal: AbortSignal;
        cleanup: () => void;
    } {
        const controller = new AbortController();
        this.activeWaitControllers.add(controller);

        const onAbort = () => {
            controller.abort(createAbortError("PilotSwarmClient wait aborted", externalSignal?.reason));
        };

        if (externalSignal) {
            if (externalSignal.aborted) {
                onAbort();
            } else {
                externalSignal.addEventListener("abort", onAbort, { once: true });
            }
        }

        return {
            controller,
            signal: controller.signal,
            cleanup: () => {
                if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
                this.activeWaitControllers.delete(controller);
            },
        };
    }

    /** @internal */
    private async _getLatestResponse(orchestrationId: string): Promise<SessionResponsePayload | null> {
        if (!this.duroxideClient) return null;
        try {
            const raw = await this.duroxideClient.getValue(orchestrationId, RESPONSE_LATEST_KEY);
            if (!raw) return null;
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            return parsed ?? null;
        } catch {
            return null;
        }
    }

    /** @internal */
    async _getSessionInfo(sessionId: string, options?: { includeResultSource?: boolean }): Promise<PilotSwarmSessionInfo> {
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla ClientReadRow
        const cmsRow = await this._catalog.getSession(sessionId);

        // Merge with live customStatus for real-time fields
        const orchestrationId = `session-${sessionId}`;
        let customStatus: any = {};
        let orchStatus: any = {};

        if (this.duroxideClient) {
            try {
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla ClientReadStatus
                orchStatus = await this.duroxideClient.getStatus(orchestrationId);
                if (orchStatus.customStatus) {
                    try {
                        customStatus = typeof orchStatus.customStatus === "string"
                            ? JSON.parse(orchStatus.customStatus) : orchStatus.customStatus;
                    } catch {}
                }
            } catch {}
        }

        const latestResponse = customStatus?.responseVersion
            ? await this._getLatestResponse(orchestrationId)
            : null;

        const cronActive = customStatus.cronActive === true;
        const cronInterval = typeof customStatus.cronInterval === "number" ? customStatus.cronInterval : undefined;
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
        const status = deriveStatusFromCmsAndRuntime({
            row: cmsRow,
            customStatus,
            latestResponse,
            orchestrationStatus: orchStatus.status,
        });

        // The session's kind too (review R2-RT-2): a workflow's run end is never written over by this read.
        const terminalStatusInput = cmsRow ? {
            sessionKind: cmsRow.sessionKind,
            parentSessionId: cmsRow.parentSessionId,
            isSystem: cmsRow.isSystem,
            rowState: cmsRow.state,
            status: customStatus?.status,
            orchestrationStatus: orchStatus.status,
            cronActive,
            cronInterval,
            turnResultType: customStatus?.turnResult?.type,
            latestResponseType: latestResponse?.type,
        } : null;

        if (cmsRow && terminalStatusInput && shouldSyncCompletedStatus(terminalStatusInput)) {
            await this._catalog.updateSession(sessionId, {
                state: "completed",
                lastError: null,
                waitReason: null,
            }).catch(() => {});
        } else if (cmsRow && terminalStatusInput && shouldSyncFailedStatus(terminalStatusInput)) {
            const failureMessage =
                (typeof customStatus?.error === "string" && customStatus.error.trim())
                    ? customStatus.error.trim()
                    : (typeof cmsRow.lastError === "string" && cmsRow.lastError.trim())
                        ? cmsRow.lastError.trim()
                        : null;
            await this._catalog.updateSession(sessionId, {
                state: "failed",
                waitReason: null,
                ...(failureMessage ? { lastError: failureMessage } : {}),
            }).catch(() => {});
        } else if (cmsRow && terminalStatusInput && shouldRecordWorkflowControllerFailed(terminalStatusInput)) {
            // Re-check R2-RT2-RC1: a workflow's row is never written from this read's snapshot; the workflow store records a
            // failed controller only while, under its lock, the row and the workflow's live run still say the run has not
            // ended (R2-RC2-RT2-1).
            const message = typeof customStatus?.error === "string" && customStatus.error.trim() ? customStatus.error.trim() : null;
            const store = this._catalog?.workflowStore?.() ?? null;
            await store?.recordControllerFailed({ workflowSessionId: sessionId, message }).catch(() => {});
        } else if (cmsRow) {
            // TLA+: docs/formal/session-orchestration/OwnedRetry.tla StatusRead
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla ClientReadStatus
            const recoveredState = resolveStaleRunningRowRecovery({
                rowState: cmsRow.state,
                status: customStatus?.status,
                orchestrationStatus: orchStatus.status,
                sessionKind: cmsRow.sessionKind,
            });
            if (recoveredState) {
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla ClientWrite
                await this._catalog.updateSession(sessionId, {
                    state: recoveredState,
                    lastError: null,
                    ...(recoveredState === "waiting" || recoveredState === "input_required"
                        ? {}
                        : { waitReason: null }),
                }).catch(() => {});
            }
        }

        const effectiveError = (status === "error" || status === "failed")
            ? (orchStatus.status === "Failed" ? orchStatus.error : (customStatus?.error ?? cmsRow?.lastError ?? undefined))
            : undefined;
        const completedResponse = customStatus.turnResult?.type === "completed"
            ? customStatus.turnResult
            : latestResponse?.type === "completed" ? latestResponse : undefined;
        const resultSource = completedResponse ? "response"
            : orchStatus.status === "Completed" ? "orchestration" : undefined;

        return {
            sessionId,
            sessionKind: cmsRow?.sessionKind ?? "agent",
            status,
            model: cmsRow?.model ?? undefined,
            title: cmsRow?.title ?? undefined,
            agentId: cmsRow?.agentId ?? undefined,
            owner: cmsRow?.owner ?? undefined,
            viewerGroupId: cmsRow?.groupId ?? undefined,
            shortSummary: cmsRow?.shortSummary ?? undefined,
            summaryState: cmsRow?.summaryState ?? undefined,
            summaryUpdatedAt: cmsRow?.summaryUpdatedAt ?? undefined,
            createdAt: cmsRow?.createdAt ?? new Date(),
            updatedAt: cmsRow?.updatedAt ?? new Date(),
            iterations: customStatus.iteration ?? cmsRow?.currentIteration ?? 0,
            pendingQuestion: resolvePendingQuestion(status, customStatus, latestResponse),
            waitingUntil: customStatus.waitSeconds
                ? new Date(Date.now() + customStatus.waitSeconds * 1000)
                : undefined,
            waitReason: customStatus.waitReason,
            cronActive,
            cronInterval,
            cronKind,
            cronNextFireAt,
            cronTimezone,
            cronMaxFires,
            cronFiresCompleted,
            cronReason: typeof customStatus.cronReason === "string" ? customStatus.cronReason : undefined,
            contextUsage: customStatus?.contextUsage && typeof customStatus.contextUsage === "object"
                ? customStatus.contextUsage
                : undefined,
            result: completedResponse ? completedResponse.content
                : (orchStatus.status === "Completed" ? orchStatus.output : undefined),
            ...(options?.includeResultSource && resultSource ? { resultSource } : {}),
            error: effectiveError,
        };
    }

    /** @internal */
    private async _waitForTurnResult(
        orchestrationId: string,
        sessionId: string,
        onUserInput: UserInputHandler | undefined,
        timeout: number,
        onIntermediateContent?: (content: string) => void,
        externalSignal?: AbortSignal,
    ): Promise<string | undefined> {
        const { signal, cleanup } = this._createWaitSignal(externalSignal);
        const getDuroxideClient = () => {
            const client = this.duroxideClient;
            if (!client) {
                throwIfAborted(signal, `PilotSwarmClient stopped while waiting for response (${orchestrationId})`);
                throw new Error(`PilotSwarmClient stopped while waiting for response (${orchestrationId})`);
            }
            return client;
        };
        const waitPromise = (async () => {
            const deadline = timeout > 0 ? Date.now() + timeout : Infinity;
            let lastSeenVersion = this.lastSeenStatusVersion.get(orchestrationId) ?? 0;
            let lastSeenIteration = this.lastSeenIteration.get(orchestrationId) ?? -1;
            let lastSeenResponseVersion = this.lastSeenResponseVersion.get(orchestrationId) ?? 0;

            while (Date.now() < deadline) {
                throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);
                const remaining = deadline === Infinity
                    ? WAIT_POLL_SLICE_MS
                    : Math.min(deadline - Date.now(), WAIT_POLL_SLICE_MS);
                if (remaining <= 0) break;

                let statusResult: any;
                try {
                    statusResult = await getDuroxideClient().waitForStatusChange(
                        orchestrationId, lastSeenVersion, 1_000, remaining,
                    );
                } catch {
                    throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);
                    await new Promise(r => setTimeout(r, 1_000));
                    throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);
                    const orchStatus = await getDuroxideClient().getStatus(orchestrationId);
                    if (orchStatus.status === "Failed") throw new Error(orchStatus.error ?? "Orchestration failed");
                    if (orchStatus.status === "Completed") return orchStatus.output;
                    const currentVersion = orchStatus.customStatusVersion || 0;
                    if (currentVersion < lastSeenVersion) {
                        lastSeenVersion = 0;
                        lastSeenIteration = -1;
                    }
                    continue;
                }

                throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);

                if (statusResult.customStatusVersion > lastSeenVersion) {
                    lastSeenVersion = statusResult.customStatusVersion;
                } else if (statusResult.customStatusVersion < lastSeenVersion) {
                    lastSeenVersion = statusResult.customStatusVersion;
                    lastSeenIteration = -1;
                }

                let customStatus: any = null;
                if (statusResult.customStatus) {
                    try {
                        customStatus = typeof statusResult.customStatus === "string"
                            ? JSON.parse(statusResult.customStatus) : statusResult.customStatus;
                    } catch {}
                }

                if (customStatus) {
                    if (customStatus.intermediateContent && onIntermediateContent) {
                        onIntermediateContent(customStatus.intermediateContent);
                    }

                    if (customStatus.status === "error" && customStatus.authFailure) {
                        // Terminal auth failure: the orchestration stopped
                        // retrying this turn and will publish no response until
                        // credentials are fixed. Surface the real error now
                        // instead of burning the caller's full timeout. Record
                        // the seen version so a retry after the credential is
                        // fixed does not re-throw on this stale status.
                        this.lastSeenStatusVersion.set(orchestrationId, lastSeenVersion);
                        this.lastSeenIteration.set(orchestrationId, lastSeenIteration);
                        this.lastSeenResponseVersion.set(orchestrationId, lastSeenResponseVersion);
                        throw new Error(String(customStatus.error ?? "Model provider authentication failed"));
                    }

                    if (customStatus.turnResult && customStatus.iteration > lastSeenIteration) {
                        lastSeenIteration = customStatus.iteration;
                        const result = customStatus.turnResult;

                        if (result.type === "completed") {
                            if (customStatus.status === "idle") {
                                if (onIntermediateContent) onIntermediateContent(result.content);
                                this.lastSeenStatusVersion.set(orchestrationId, lastSeenVersion);
                                this.lastSeenIteration.set(orchestrationId, lastSeenIteration);
                                return result.content;
                            }
                            if (onIntermediateContent) onIntermediateContent(result.content);
                        }

                        if (result.type === "input_required" && onUserInput) {
                            const response = await onUserInput(
                                {
                                    question: result.question,
                                    choices: result.choices,
                                    allowFreeform: result.allowFreeform,
                                },
                                { sessionId },
                            );
                            throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);
                            await enqueueGuardedSessionEvent({
                                duroxideClient: getDuroxideClient(),
                                markerReader: this._workflowStoreOrNull(),
                                instanceId: orchestrationId,
                                queueName: "messages",
                                payload: JSON.stringify(response),
                                sessionId,
                            });
                            continue;
                        }
                    }

                    if (customStatus.responseVersion && customStatus.responseVersion > lastSeenResponseVersion) {
                        const response = await this._getLatestResponse(orchestrationId);
                        lastSeenResponseVersion = Math.max(
                            lastSeenResponseVersion,
                            response?.version ?? customStatus.responseVersion,
                        );

                        if (response?.type === "completed" && response.content) {
                            if (customStatus.status === "idle" || customStatus.status === "completed") {
                                if (onIntermediateContent) onIntermediateContent(response.content);
                                this.lastSeenStatusVersion.set(orchestrationId, lastSeenVersion);
                                this.lastSeenIteration.set(orchestrationId, lastSeenIteration);
                                this.lastSeenResponseVersion.set(orchestrationId, lastSeenResponseVersion);
                                return response.content;
                            }
                            if (onIntermediateContent) onIntermediateContent(response.content);
                        }

                        if (response?.type === "error" && response.content) {
                            throw new Error(response.content);
                        }

                        if (response?.type === "wait" && response.content && onIntermediateContent) {
                            onIntermediateContent(response.content);
                        }

                        if (response?.type === "input_required" && response.question && onUserInput) {
                            const responseInput = await onUserInput(
                                {
                                    question: response.question,
                                    choices: response.choices,
                                    allowFreeform: response.allowFreeform,
                                },
                                { sessionId },
                            );
                            throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);
                            await enqueueGuardedSessionEvent({
                                duroxideClient: getDuroxideClient(),
                                markerReader: this._workflowStoreOrNull(),
                                instanceId: orchestrationId,
                                queueName: "messages",
                                payload: JSON.stringify(responseInput),
                                sessionId,
                            });
                            continue;
                        }
                    }
                }

                const orchStatus = await getDuroxideClient().getStatus(orchestrationId);
                if (orchStatus.status === "Failed") throw new Error(orchStatus.error ?? "Orchestration failed");
                if (orchStatus.status === "Completed") return orchStatus.output;
                const currentVersion = orchStatus.customStatusVersion || 0;
                if (currentVersion < lastSeenVersion) {
                    lastSeenVersion = 0;
                    lastSeenIteration = -1;
                    this.lastSeenStatusVersion.set(orchestrationId, 0);
                }
            }

            throwIfAborted(signal, `PilotSwarmClient wait aborted (${orchestrationId})`);
            this.lastSeenResponseVersion.set(orchestrationId, lastSeenResponseVersion);
            throw new Error(`Timeout waiting for response (${timeout}ms)`);
        })();

        this.activeWaitPromises.add(waitPromise);
        try {
            return await waitPromise;
        } finally {
            this.activeWaitPromises.delete(waitPromise);
            cleanup();
        }
    }
}

/**
 * PilotSwarmSession — session handle.
 * Mirrors CopilotSession API, routes through duroxide orchestration.
 *
 * Event delivery:
 *   on(eventType, handler) — polls CMS session_events table for new events.
 *   on(handler)            — catch-all, receives every event type.
 *   Returns unsubscribe function. Polling starts on first subscription.
 */
export type SessionEventHandler = (event: SessionEvent) => void;

export class PilotSwarmSession {
    readonly sessionId: string;
    readonly toolsSandbox: SessionRow["toolsSandbox"] | null;
    private client: PilotSwarmClient;
    private onUserInput?: UserInputHandler;
    lastOrchestrationId?: string;

    // Event subscription state
    private static POLL_INTERVAL = 500; // ms when LISTEN wake is disconnected
    private static FALLBACK_POLL_INTERVAL = 5_000; // ms safety fallback when LISTEN wake is connected
    private static PAGE_SIZE = 200;
    private handlers = new Map<string | null, Set<SessionEventHandler>>();
    private lastSeenSeq = 0;
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private pollIntervalMs = PilotSwarmSession.POLL_INTERVAL;
    private polling = false;
    private pollPending = false;

    /** @internal */
    constructor(
        sessionId: string,
        client: PilotSwarmClient,
        onUserInput?: UserInputHandler,
        toolsSandbox: SessionRow["toolsSandbox"] | null = null,
    ) {
        this.sessionId = sessionId;
        this.client = client;
        this.onUserInput = onUserInput;
        this.toolsSandbox = toolsSandbox;
    }

    async sendAndWait(
        prompt: string,
        timeout?: number,
        onIntermediateContent?: (content: string) => void,
        opts?: { signal?: AbortSignal; requiredTool?: string },
    ): Promise<string | undefined> {
        return this.client._startAndWait(
            this.sessionId,
            prompt,
            this.onUserInput,
            timeout,
            onIntermediateContent,
            opts,
        );
    }

    async send(prompt: string, opts?: { bootstrap?: boolean; requiredTool?: string; clientMessageIds?: string[]; sender?: MessageSender; attachments?: PromptAttachmentRef[] }): Promise<void> {
        await this.client._assertSessionNotDetached(this.sessionId);
        this.lastOrchestrationId = await this.client._startTurn(this.sessionId, prompt, opts);
    }

    async wait(timeout?: number, opts?: { signal?: AbortSignal }): Promise<string | undefined> {
        if (!this.lastOrchestrationId) throw new Error("No pending turn. Call send() first.");
        return this.client._waitForTurnResult_external(
            this.lastOrchestrationId,
            this.sessionId,
            this.onUserInput,
            timeout ?? 300_000,
            opts?.signal,
        );
    }

    /**
     * Subscribe to session events.
     *
     * Overloads:
     *   on(eventType, handler) — typed subscription (e.g. "assistant.message")
     *   on(handler)            — catch-all subscription
     *
     * Returns an unsubscribe function. Polling starts automatically.
     */
    on(eventType: string, handler: SessionEventHandler): () => void;
    on(handler: SessionEventHandler): () => void;
    on(eventTypeOrHandler: string | SessionEventHandler, handler?: SessionEventHandler): () => void {
        const handle = this.client._sessionEventHandle(this.sessionId, this);
        return typeof eventTypeOrHandler === "function"
            ? handle._on(null, eventTypeOrHandler)
            : handle._on(eventTypeOrHandler, handler!);
    }

    /** @internal */
    _on(key: string | null, fn: SessionEventHandler): () => void {
        if (!this.handlers.has(key)) {
            this.handlers.set(key, new Set());
        }
        this.handlers.get(key)!.add(fn);

        // Start polling if not already running
        this._startPolling();

        return () => {
            const set = this.handlers.get(key);
            if (set) {
                set.delete(fn);
                if (set.size === 0) this.handlers.delete(key);
            }
            // Stop polling if no handlers left
            if (this.handlers.size === 0) {
                this._stopPolling();
            }
        };
    }

    /**
     * Raise a typed durable signal (`SessionSignalV1`) into this session.
     * Start-aware: starts a pending session at the latest orchestration version
     * and enqueues the signal onto the durable `messages` queue.
     */
    async raiseSignal(name: string, opts?: RaiseSignalOptions): Promise<RaiseSignalReceipt> {
        return this.client._raiseSignal(this.sessionId, name, opts);
    }

    /**
     * @deprecated Use `raiseSignal()` for typed durable signals.
     * Enqueue a custom event on this session's message queue. F-FU9-2: the event's own `sender` is never trusted (a
     * client could label a person's prompt as an agent's or the runtime's and so merge it with one, FU-9): it is
     * dropped, and `opts.sender`, which the API edge stamps from the validated caller as for sendMessage, is used.
     */
    async sendEvent(eventName: string, data: unknown, opts?: { sender?: MessageSender }): Promise<void> {
        await this.client._assertSessionNotDetached(this.sessionId);
        // Durable workflow intake & signals: `workflowIntake` and `signal` are reserved on a
        // session's message queue. This generic event ingress refuses both fields (defense in depth),
        // checked on the input object and again after JSON serialization so a toJSON cannot add them.
        const reservedField = (value: unknown): string | null => {
            if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
            if (Object.hasOwn(value, "workflowIntake")) return "workflowIntake";
            if (Object.hasOwn(value, "signal")) return "signal";
            return null;
        };
        const refusal = (field: string) => Object.assign(
            new Error(`A session event cannot carry the reserved field ${field}.`),
            { code: "INVALID_REQUEST", status: 400 },
        );
        const rawField = reservedField(data);
        if (rawField) throw refusal(rawField);
        let serialized = JSON.stringify(data);
        if (serialized !== undefined) {
            const parsedField = reservedField(JSON.parse(serialized));
            if (parsedField) throw refusal(parsedField);
        }
        if (serialized !== undefined) {
            const parsed = JSON.parse(serialized);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                const sender = normalizeMessageSender(opts?.sender);
                if (Object.hasOwn(parsed, "sender") || sender) {
                    delete parsed.sender;
                    if (sender) parsed.sender = sender;
                    serialized = JSON.stringify(parsed);
                }
            }
        }
        // A person's custom event cannot feed a workflow agent state's subtree either (design 03, R13). A client that
        // offers no workflow store (no lineage to read) has no agent states: the policy's own rule for a null store.
        await assertWorkflowHumanInputAllowed(this.client._workflowStoreOrNull?.() ?? null, this.sessionId, "event");
        const duroxideClient = this.client._getDuroxideClient();
        const orchestrationId = this.lastOrchestrationId ?? `session-${this.sessionId}`;
        if (duroxideClient) {
            await enqueueGuardedSessionEvent({
                duroxideClient,
                markerReader: this.client._workflowStoreOrNull?.() ?? null,
                instanceId: orchestrationId,
                queueName: "messages",
                payload: serialized,
                sessionId: this.sessionId,
                beforeSend: () => this.client._assertOrchestrationVersionSupported?.(orchestrationId, this.sessionId, "sendEvent") ?? Promise.resolve(),
            });
        }
    }

    /**
     * Cancel one or more queued (durable) pending messages by their
     * UI-generated client message ids.
     *
     * Enqueues a tombstone envelope on the same durable messages queue. The
     * orchestration drain marks the matching ids as cancelled and drops any
     * matching prompts before they reach the LLM. Already-processed messages
     * are unaffected (no-op). Idempotent and safe to call repeatedly.
     */
    async cancelPendingMessage(clientMessageIds: string[]): Promise<void> {
        const ids = (clientMessageIds || []).filter((id): id is string => typeof id === "string" && Boolean(id));
        if (ids.length === 0) return;
        const duroxideClient = this.client._getDuroxideClient();
        if (!duroxideClient) return;
        const orchestrationId = this.lastOrchestrationId ?? `session-${this.sessionId}`;
        await enqueueGuardedSessionEvent({
            duroxideClient,
            markerReader: this.client._workflowStoreOrNull?.() ?? null,
            instanceId: orchestrationId,
            queueName: "messages",
            payload: JSON.stringify({ cancelPending: ids }),
            sessionId: this.sessionId,
            beforeSend: () => this.client._assertOrchestrationVersionSupported?.(orchestrationId, this.sessionId, "cancelPendingMessage") ?? Promise.resolve(),
        });
    }

    async abort(): Promise<void> {
        const duroxideClient = this.client._getDuroxideClient();
        const orchestrationId = this.lastOrchestrationId ?? `session-${this.sessionId}`;
        if (duroxideClient) {
            await duroxideClient.cancelInstance(orchestrationId, "User abort");
        }
    }

    async destroy(): Promise<void> {
        this._stopPolling();
        await this.client._deleteSessionAuthorized(this.sessionId);
    }

    /** Get a provider-capped latest page of persisted events from CMS. Use event paging to drain complete history. */
    async getMessages(limit?: number): Promise<SessionEvent[]> {
        const catalog = this.client._getCatalog();
        return catalog.getSessionEvents(this.sessionId, undefined, limit);
    }

    async getInfo(): Promise<PilotSwarmSessionInfo> {
        return this.client._getSessionInfo(this.sessionId);
    }

    // ─── Private: event polling ──────────────────────────────

    private _desiredPollIntervalMs(): number {
        return this.client._isLiveEventWakeConnected()
            ? PilotSwarmSession.FALLBACK_POLL_INTERVAL
            : PilotSwarmSession.POLL_INTERVAL;
    }

    private _armPollTimer(intervalMs: number): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        this.pollIntervalMs = intervalMs;
        this.pollTimer = setInterval(() => this._wake(null), intervalMs);
        (this.pollTimer as any).unref?.();
    }

    private _startPolling(): void {
        if (this.pollTimer) return;
        this._armPollTimer(this._desiredPollIntervalMs());
        // Fire immediately too
        this._wake(null);
    }

    private _stopPolling(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        this.pollPending = false;
    }

    /** @internal */
    _onLiveEventWakeConnectionChanged(connected: boolean, reconnected: boolean): void {
        if (this.handlers.size === 0) return;
        const desired = connected
            ? PilotSwarmSession.FALLBACK_POLL_INTERVAL
            : PilotSwarmSession.POLL_INTERVAL;
        if (this.pollTimer && this.pollIntervalMs !== desired) {
            this._armPollTimer(desired);
        }
        if (reconnected) {
            this._wake(null);
        }
    }

    /**
     * @internal Gap-free wake entry point verified by docs/formal/SessionEventWake.tla.
     * Drops stale hints (`maxSeq <= lastSeenSeq`), sets `pollPending` if a query is
     * already in flight, or starts `_poll()` immediately when idle.
     */
    _wake(maxSeq: number | null = null): void {
        if (this.handlers.size === 0) return;
        if (typeof maxSeq === "number" && Number.isFinite(maxSeq) && maxSeq <= this.lastSeenSeq) {
            return;
        }
        if (this.polling) {
            this.pollPending = true;
            return;
        }
        void this._poll();
    }

    /** @internal */
    _closeEventSubscriptions(): void {
        this.handlers.clear();
        this._stopPolling();
    }

    private async _poll(): Promise<void> {
        if (this.polling) {
            this.pollPending = true;
            return;
        }
        this.polling = true;
        try {
            const catalog = this.client._getCatalog();
            do {
                // Clear pollPending BEFORE reading the DB snapshot so any wake
                // arriving while getSessionEvents is in flight triggers a follow-up page.
                this.pollPending = false;
                if (this.handlers.size === 0) break;
                const events = await catalog.getSessionEvents(
                    this.sessionId,
                    this.lastSeenSeq > 0 ? this.lastSeenSeq : undefined,
                    PilotSwarmSession.PAGE_SIZE,
                );
                for (const event of events) {
                    if (this.handlers.size === 0) break;
                    if (event.seq <= this.lastSeenSeq) continue;
                    this.lastSeenSeq = event.seq;
                    this._dispatch(event);
                }
                if (events.length >= PilotSwarmSession.PAGE_SIZE) {
                    this.pollPending = true;
                }
            } while (this.pollPending && this.handlers.size > 0);
        } catch {
            // Swallow — will retry on next wake or safety fallback poll
        } finally {
            this.polling = false;
            if (this.pollPending && this.handlers.size > 0) {
                this.pollPending = false;
                void this._poll();
            }
        }
    }

    private _dispatch(event: SessionEvent): void {
        // Snapshot handler sets so re-entrant unsubscribes do not skip siblings,
        // and isolate individual listener throws so one faulty callback never
        // stalls sibling subscribers or aborts the _poll() drain loop.
        const typed = this.handlers.get(event.eventType);
        if (typed) {
            for (const fn of Array.from(typed)) {
                try {
                    fn(event);
                } catch {
                    // Isolate faulty subscriber from sibling handlers and poll drain
                }
            }
        }
        const catchAll = this.handlers.get(null);
        if (catchAll) {
            for (const fn of Array.from(catchAll)) {
                try {
                    fn(event);
                } catch {
                    // Isolate faulty subscriber from sibling handlers and poll drain
                }
            }
        }
    }
}   
