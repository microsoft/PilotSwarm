/**
 * pilotswarm — A durable execution runtime for GitHub Copilot SDK agents.
 *
 * Client access goes through a deployment's Web API (web mode — the
 * supported mode; no database or storage credentials in the caller):
 *
 * @example
 * ```typescript
 * import { PilotSwarmClient } from "pilotswarm-sdk";
 *
 * const client = new PilotSwarmClient({ apiUrl: "https://portal.example.com" });
 * await client.start();
 *
 * const session = await client.createSession();
 * const response = await session.sendAndWait("Hello!");
 * ```
 *
 * Workers always run backend-side against the datastore directly:
 *
 * @example
 * ```typescript
 * import { PilotSwarmWorker, defineTool } from "pilotswarm-sdk";
 *
 * const worker = new PilotSwarmWorker({ store, githubToken });
 * worker.registerTools([myTool]);
 * await worker.start();
 * ```
 *
 * Direct client construction (`new PilotSwarmClient({ store })`) remains for
 * trusted server-side embedding and internal testing.
 */

export { PilotSwarmClient, PilotSwarmSession } from "./client.js";
export type { SessionEventHandler } from "./client.js";
export { PilotSwarmWorker } from "./worker.js";
export {
    DURABLE_SESSION_LATEST_VERSION,
    DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION,
    DURABLE_SESSION_RETIRED_MIN_VERSION,
    DURABLE_SESSION_RETIRED_MAX_VERSION,
    DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
    DURABLE_SESSION_LEGACY_ARCHIVE_URL,
    DURABLE_SESSION_LEGACY_BUILD_DOC,
    ORCHESTRATION_VERSION_RETIRED_CODE,
    extractSessionOrchestrationVersion,
    isRetiredSessionOrchestrationVersion,
    retiredSessionOrchestrationError,
} from "./orchestration-version.js";
export type { RetiredSessionOrchestrationError } from "./orchestration-version.js";
export {
    DURABLE_SESSION_ORCHESTRATION_NAME,
    DURABLE_SESSION_ORCHESTRATION_REGISTRY,
    DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS,
} from "./orchestration-registry.js";
export {
    SIGNAL_MIN_ORCHESTRATION_VERSION,
    SIGNAL_STATE_KV_KEY,
    SIGNAL_NAME_RE,
    SIGNAL_ID_RE,
    SIGNAL_MAX_DATA_BYTES,
    SIGNAL_MAX_DATA_DEPTH,
    SIGNAL_MAX_DATA_NODES,
    SIGNAL_MAX_PAYLOAD_REF_BYTES,
    SIGNAL_BUFFER_LIMIT,
    SIGNAL_DEDUP_LIMIT,
    SIGNAL_WAIT_MAX_NAMES,
    SIGNAL_WAIT_MAX_TIMEOUT_SECONDS,
    SIGNAL_EVENT_TYPES,
    isSignalSupportedOrchestrationVersion,
    validateSignalName,
    validateSignalId,
    validateSignalData,
    validateSignalPayloadRef,
    validateSignalWaitNames,
    validateSignalWaitTimeout,
    sanitizeSignalWaitReason,
    sanitizeSignalSource,
    buildSignalEnvelope,
    sanitizeSignalEnvelope,
    formatSignalResumePrompt,
    formatSignalTimeoutPrompt,
    formatSignalInterruptNote,
} from "./session-signals.js";
export type {
    JsonPrimitive,
    JsonValue,
    SignalSourceKind,
    SignalSource,
    SessionSignalV1,
    SignalWaitMode,
    PendingSignalWait,
    SignalRaceWinner,
    SignalRaceLosers,
    SignalRaceOutcome,
    SignalBufferEntryMeta,
    SessionSignalStateView,
    RaiseSignalOptions,
    RaiseSignalReceipt,
    SignalEventType,
} from "./session-signals.js";
export { FEATURE_ALWAYS_ON_NOTICE, FEATURE_FLAGS, FeatureFlagError, FeatureFlagResolutionError, isAlwaysOn } from "./feature-flags.js";
export type { FeatureKey, FeatureDecision, FeatureDefinition, FeatureSetting, ResolveOptions } from "./feature-flags.js";
export { COPILOT_SDK_V2_FEATURE, parseCopilotSdkVersionEnv, resolveCopilotSdkVersion } from "./copilot-sdk-version.js";
export type { CopilotSdkVersion, CopilotSdkFeatureCacheLike, ResolveCopilotSdkVersionOptions } from "./copilot-sdk-version.js";
export {
    buildCopilotV2SessionModelConfig,
    prepareToolsForSdkVersion,
    READ_ONLY_IDEMPOTENT_TOOL_NAMES,
    selectUtilityModel,
    textOnlyCopilotSessionOptions,
} from "./copilot-client.js";
export { FeatureFlagCache } from "./feature-flag-cache.js";
export { FeatureStore } from "./feature-store.js";
export { MotdStore, MotdError, MOTD_IMAGE_MAX_BYTES, MOTD_BODY_MAX_BYTES, MOTD_IMAGE_TYPES } from "./motd-store.js";
export type { MotdViewer, MotdCreateInput, MotdMessage, MotdHistoryMessage, MotdImageInput } from "./motd-store.js";
export { MOTD_OPERATION_SPECS, motdToolParameters, motdCreateInput, runMotdStoreOperation, createMotdTools } from "./motd-tools.js";
export type { MotdArgs, MotdOperationSpec, MotdArtifactImage, MotdToolProperty } from "./motd-tools.js";
export { FEATURE_OPERATION_SPECS, featureToolParameters } from "./feature-tools.js";
export type { FeatureViewer, FeatureView, FeatureMutation, FeatureMutationResult } from "./feature-store.js";
export { PilotSwarmManagementClient, createManagementClient } from "./management-client.js";
export type { PilotSwarmWebOptions } from "./web/api-connection.js";
export { WebPilotSwarmClient, WebPilotSwarmSession } from "./web/web-client.js";
export { WebPilotSwarmManagementClient } from "./web/web-management-client.js";
export type { SharedManagementSurface } from "./web/web-management-client.js";
export { createManagementOps } from "./web/generated-op-methods.js";
export type { ManagementOps } from "./web/generated-op-methods.js";
export { WebFactStore, WebEnhancedFactStore, createWebFactStore } from "./web/web-fact-store.js";
export { WebGraphStore, createWebGraphStore } from "./web/web-graph-store.js";
export type {
    PilotSwarmSessionView,
    SessionPageCursor,
    ListSessionsPageOptions,
    PilotSwarmSessionPage,
    ModelSummary,
    SessionStatusChange,
    SessionOrchestrationStats,
    ExecutionHistoryEvent,
    PilotSwarmManagementClientOptions,
    RestartSystemSessionOptions,
    RestartSystemSessionResult,
    SystemSessionRestartDisposition,
    ModelDefaultInput,
    SystemModelDefaultInput,
    ResolvedModelDefault,
    ProviderDeleteResult,
    CreateSessionForWorkflowOptions,
    CreatedWorkflowCoordinatingSession,
} from "./management-client.js";
export { WebhookStore } from "./webhook-store.js";
export type { ClaimedOutboxItem, CoalescingClaimResult } from "./webhook-store.js";
export { WebhookRuntime } from "./webhook-runtime.js";
export type { WebhookRoutingHost } from "./webhook-runtime.js";
export {
    WEBHOOK_PROVIDERS,
    GITHUB_WEBHOOK_EVENTS,
    ADO_WEBHOOK_EVENTS,
    WEBHOOK_NORMALIZED_FILTER_FIELDS,
    WEBHOOK_MAX_GENERIC_BYTES,
    WEBHOOK_MAX_PROVIDER_BYTES,
    WEBHOOK_MAX_BINDINGS_PER_CONNECTOR,
    WEBHOOK_DEFAULT_ENDPOINT_TTL_SECONDS,
    WEBHOOK_MAX_ENDPOINT_TTL_SECONDS,
    WEBHOOK_CAPABILITY_PREFIX,
    WEBHOOK_TERMINAL_RECEIPT_STATUSES,
} from "./webhook-types.js";
export type {
    WebhookProvider,
    WebhookNormalizedFilterField,
    WebhookPrincipal,
    WebhookViewer,
    WebhookSecretResolver,
    WebhookConnectorAuthConfig,
    WebhookConnectorRecord,
    WebhookSessionTemplateConfig,
    WebhookSessionTemplateRecord,
    WebhookBindingActionKind,
    WebhookBindingFilterValue,
    WebhookBindingFilters,
    WebhookCoalesceKey,
    WebhookCoalesceMatchAction,
    WebhookCoalescingConfig,
    WebhookBindingActionConfig,
    WebhookBindingRecord,
    SignalEndpointRecord,
    MintedSignalEndpoint,
    WebhookNormalizedEvent,
    WebhookReceiptStatus,
    WebhookReceiptTimelineEntry,
    WebhookReceiptRecord,
    WebhookRetentionPolicy,
    WebhookMetricsSummary,
    WebhookBindingTestResult,
    WebhookIngressRequest,
    WebhookIngressResponse,
    WebhookIngressConfig,
} from "./webhook-types.js";
export {
    createWebhookError,
    mintCapabilityToken,
    hashCapabilityToken,
    isValidCapabilityToken,
    redactWebhookCapabilities,
    redactWebhookCapabilitiesInValue,
    validateSecretRef,
    createEnvWebhookSecretResolver,
    verifyHmacSha256,
    verifyBasicAuth,
    normalizeIpAddress,
    isLoopbackAddress,
    isTrustedProxy,
    resolveWebhookTransport,
    assertWebhookTransport,
    assertWebhookBindPolicy,
    assertJsonContentType,
    parseWebhookJsonBody,
    sanitizeWebhookUrl,
    isPrivateOrLinkLocalIp,
    assertSafeOutboundUrl,
    normalizeGitHubEvent,
    normalizeAdoEvent,
    normalizeProviderEvent,
    validateWebhookFilters,
    evaluateWebhookFilters,
    computeCoalesceKey,
    renderWebhookTitle,
    renderWebhookPrompt,
} from "./webhook-validation.js";
export type { ResolvedWebhookTransport } from "./webhook-validation.js";
export {
    SessionManager,
    MANAGED_WINDOWS_SANDBOX_HINT,
    composeManagedCliExcludedTools,
    createManagedBuiltInOverrideHandler,
    formatManagedBackgroundCommandHint,
    formatManagedBuiltInToolHint,
    withManagedBuiltInToolHint,
    isManagedToolsSandboxSession,
    withManagedRepoInstructions,
} from "./session-manager.js";
export { ManagedSession } from "./managed-session.js";
export { TurnEventBatcher } from "./session-proxy.js";
export type { TurnEventBatcherOptions } from "./session-proxy.js";
export { SessionBlobStore, createSessionBlobStore } from "./blob-store.js";
export { FilesystemSessionStore, FilesystemArtifactStore } from "./session-store.js";
export { PgFactStore, createFactStoreForUrl, createGraphStoreForUrl, resolveFactsTarget, isEnhancedFactStore, EnhancedFactsUnsupportedError } from "./facts-store.js";
// Convenience: map HORIZON_* env vars to worker enhanced-facts/graph config.
export { horizonConfigFromEnv } from "./horizon-env.js";
// Workflow test mode, hidden unless PILOTSWARM_WORKFLOW_TEST_MODE=on (Workflow Simplified, spec 16).
export {
    WORKFLOW_TEST_MODE_ENABLED, WORKFLOW_TEST_MODE_OPERATIONS, WORKFLOW_TEST_MODE_VARIABLE, workflowTestModeFromEnv, workflowTestModeNotice,
} from "./workflow/test-mode-switch.js";
export {
    WORKFLOW_SCRIPTS_DISABLED, WORKFLOW_SCRIPTS_UNKNOWN_VALUE_WARNING, WORKFLOW_SCRIPTS_VARIABLE, resetWorkflowScriptsWarning,
    workflowScriptsDisabledText, workflowScriptsEnabledFromEnv, workflowScriptsOptionFromEnv, workflowScriptNodes,
} from "./workflow/scripts-gate.js";
export { WORKFLOW_SANDBOX_UNKNOWN, WORKFLOW_SCRIPTS_NOT_IN_SANDBOX } from "./workflow/sandbox-scripts.js";
// The deployment's step-kind policy (PILOTSWARM_WORKFLOW_STEP_KINDS).
export {
    WORKFLOW_STEP_KIND_MODES, WORKFLOW_STEP_KIND_NOT_ALLOWED, WORKFLOW_STEP_KINDS, WORKFLOW_STEP_KINDS_INVALID, WORKFLOW_STEP_KINDS_VARIABLE,
    parseWorkflowStepKindPolicy, workflowStepKindAllowed, workflowStepKindPolicyFromEnv, workflowStepKindsOptionFromEnv,
    type WorkflowStepKind, type WorkflowStepKindPolicy,
} from "./workflow/step-kind-policy.js";
// Workflow: the view of a person who may read a workflow but not change it (adversarial review R2-SF-2).
export { workflowApprovalAnswers, workflowApprovalState, workflowReaderView, type WorkflowApprovalState } from "./workflow/tools.js";
export type { SendWorkflowInputRequest, WorkflowInputSendReceipt } from "./workflow/human-commands.js";
// Workflow: pure compilation and no-write validation (Phase 4).
export { compileWorkflow } from "./workflow/compiler.js";
export type { WorkflowCompileResult, WorkflowDiagnostic, WorkflowIR } from "./workflow/compiler.js";
export { scriptToolRequirements } from "./workflow/script-analysis.js";
export { validateWorkflowYaml } from "./workflow/validation.js";
export type { WorkflowValidationDiagnostic, WorkflowValidationResult } from "./workflow/validation.js";
export type { HorizonEnvConfig } from "./horizon-env.js";
export { resolveStorageConfig, DEFAULT_DUROXIDE_SCHEMA, DEFAULT_RUNTIME_STORAGE_PROVIDER, DEFAULT_DUROXIDE_STORAGE_PROVIDER } from "./storage-config.js";
// The pg.Client config for LISTEN connections to the session catalog database.
export { buildSessionCatalogPgClientConfig } from "./pg-pool-factory.js";
export type { StorageConfig, RuntimeStorageConfig, DuroxideStorageConfig, StorageConfigLegacyOptions } from "./storage-config.js";
export { runtimeStorageProviders, duroxideStorageProviders, getRuntimeStorageProvider, getDuroxideStorageProvider } from "./storage-providers.js";
export type { RuntimeStorageProvider, DuroxideStorageProvider } from "./storage-providers.js";
export { migrateLegacyDuroxideSchema } from "./duroxide-schema-migration.js";
export type { DuroxideSchemaMigrationOptions, DuroxideSchemaMigrationResult } from "./duroxide-schema-migration.js";
export { PgSessionCatalog, PgSessionCatalogProvider, computeCacheHitRatio } from "./cms.js";
export { normalizeUserRole } from "./cms.js";
export type { SessionCatalog, SessionCatalogProvider, SessionRow, SessionRowUpdates, SessionEvent, PlacementViewer, SessionPlacementResult, TopEventEmitterRow, InsertTurnMetricInput, CompleteTurnWritebackInput, TurnMetricRow, HourlyTokenBucketRow, TokensByModelRow, SessionMetricSummary, SessionMetricSummaryUpsert, FleetStats, UserStats, UserStatsBucket, UserStatsModelBucket, UserStatsOwnerKind, SessionTreeStats, SkillKind, SkillUsageRow, SessionTreeSkillUsage, FleetSkillUsageRow, FleetSkillUsage, RetrievalSurface, RetrievalOperation, RetrievalUsageRow, SessionTreeRetrievalUsage, FleetRetrievalUsageRow, FleetRetrievalUsage, GraphNodeUsageKind, GraphNodeUsageRow, FleetGraphNodeUsageRow, FleetGraphNodeUsage, GraphEdgeSearchUsageRow, UserProfile, UserPrincipal, UserRoleInfo, UserRoleValue } from "./cms.js";
export type { SessionShareAuditActor } from "./cms.js";
export {
    IDENTITY_SESSION_DENIED,
    IDENTITY_SESSIONS_DISABLED,
    IdentitySessionError,
    identitySessionsEnabled,
    DEFAULT_IDENTITY_MODE,
    runAsMeRegistered,
    principalMatchesIdentity,
    checkSessionInteraction,
    filterIdentityVisibleSessions,
    identityDenialFor,
    identitySharingFor,
    applyIdentitySharing,
    sessionSharingFor,
    sharingRefusalFor,
    SHARING_DISABLED_BY_IDENTITY_POLICY,
    LEGACY_PRIVATE_SHARING_REASON,
    READ_ONLY_SHARING_REASON,
    SharingDisabledError,
    isSharingDisabledError,
    type SessionSharing,
    type SharingDisabled,
    type IdentitySharingLevel,
    isIdentitySessionRefusal,
    rethrowIdentityError,
    IDENTITY_TRANSPORT_INCOMPATIBLE,
    IDENTITY_FACTS_DISABLED,
    guardIdentitySessionToolHandlers,
    legacyIdentityPins,
    resolveSessionIdentityId,
    interactionDecision,
    type SessionInteractionOptions,
    type SessionInteractionSource,
} from "./identity-sessions.js";
// Logical identities: registered by trusted startup code, sealed before plugins, MCP servers or requests load.
export {
    registerIdentity,
    configureDefaultIdentity,
    registerInteractionPolicy,
    declareNoInteractionPolicy,
    sealIdentityRegistry,
    identityRegistry,
    identityRegistrySealed,
    ambientProvider,
    ownerTokenBrokerProvider,
    identityProviderKind,
    IDENTITY_CROSS_TREE_REFUSED,
    identityBindError,
    isIdentityBindError,
    fixedIdentityRefusal,
    IDENTITY_ID_PATTERN,
    IDENTITY_REGISTRY_INVALID,
    IDENTITY_POLICY_SESSION_KEYS,
    REGULAR_SESSION_POLICY,
    LEGACY_RESTRICTED_SESSION_POLICY,
    IDENTITY_REGISTRY_SEALED,
    IDENTITY_REGISTRY_MISMATCH,
    IDENTITY_SELECTOR_INVALID,
    IDENTITY_SELECTOR_CONFLICT,
    IDENTITY_NOT_BINDABLE,
    IDENTITY_UNAVAILABLE,
    IDENTITY_BINDING_IMMUTABLE,
    IDENTITY_BIND_CHECK_UNAVAILABLE,
    IDENTITY_OWNER_OVERRIDE,
    IDENTITY_OWNER_MISMATCH,
    IDENTITY_USER_AUTHENTICATION_REQUIRED,
    IDENTITY_SELECTOR_RETIRED,
    IDENTITY_SELECTOR_MALFORMED,
    IDENTITY_SELECTOR_CHILD,
    IDENTITY_SELECTOR_ORDINARY_OP,
    IDENTITY_USER_AUTH_SERVICE_ONLY,
    IDENTITY_ERROR_MESSAGES,
    BIND_SETUP_REQUIRED,
    BIND_SETUP_FIX,
    INTERACTION_KINDS,
    LEGACY_DEFAULT_IDENTITY,
    LEGACY_USER_IDENTITY,
    systemSessionIdentityId,
    systemRootBinding,
    rootIdentityBinding,
    IDENTITY_BINDING_REQUIRED,
    assertIdentityFingerprint,
    declareToolIdentity,
    toolIdentityDeclaration,
    declaredToolIdentities,
    validateToolIdentityDeclarations,
    declareMcpToolIdentities,
    mcpToolIdentityDeclaration,
    declaredMcpToolIdentities,
    validateMcpToolIdentities,
    checkMcpStdioRunAs,
    mcpCanonicalServerId,
    MCP_TOOL_UNDECLARED,
    MCP_STDIO_RUN_AS_CONFLICT,
    MCP_DISPATCH_STALE,
    publishMcpToolPolicy,
    mcpServerMembers,
    mcpToolPolicyGeneration,
    discoveryContext,
    rootBindRecord,
    identityLookup,
    identityBindingOf,
    identityPinMatches,
} from "./identity-registry.js";
export {
    CREATE_SELECTOR_KEYS,
    OWNER_OVERRIDE_KEYS,
    RETIRED_SELECTOR_KEYS,
    isIdentitySelectorKey,
    rawJsonTopLevelKeys,
    readCreateSelector,
    readOrdinaryCreateSelector,
    readNamedCreateSelector,
    rawJsonKeysAt,
    identityCreateRefusal,
    type CreateSelection,
    type CreateSelectorKey,
    type CreateSelectorOptions,
} from "./identity-selector.js";
export { MCP_ROUTE_UNSUPPORTED } from "./mcp-dispatch.js";
export { MCP_CALL_GRANT_META_KEY, IDENTITY_RELAY_GRANT_INVALID } from "./mcp-call-grants.js";
export { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "./builtin-tool-names.js";
export { evaluateToolIdentity, mcpToolIdentityDecision, TOOL_CALLER_DENIED, TOOL_RUN_AS_DENIED, TOOL_UNDECLARED, type ToolIdentityCheckResult, type ToolIdentityCheckInput } from "./tool-identity-check.js";
export { listLogicalIdentities, storedPickerContext, LogicalIdentityCatalogError, LOGICAL_IDENTITY_OWNER_UNKNOWN, LOGICAL_IDENTITY_BINDING_UNRESOLVED, LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE, type LogicalIdentityCatalog, type LogicalIdentityTuple, type LogicalIdentityPickerContext } from "./logical-identity-catalog.js";
export type {
    ToolIdentityDeclaration,
    EffectiveToolIdentityDeclaration,
    McpServerToolIdentities,
    McpToolIdentityManifest,
    McpTransportBinding,
    ToolRunAs,
    ToolBindingOrigin,
    ToolScopeOverrides,
    ToolIdentityInventory,
    IdentityTokenProvider,
    IdentityProviderKind,
    IdentityPolicy,
    IdentityRegistration,
    RegisteredIdentity,
    IdentityBindPrincipal,
    IdentityBindContext,
    RootBindRecord,
    IdentityBindPrerequisiteResult,
    IdentitySelection,
    InteractionKind,
    InteractionRule,
    InteractionRuleParty,
    InteractionRuleResult,
    CrossTreeMessageParties,
    CrossTreeMessagePredicate,
    ListBindableIdentitiesResult,
    SealedIdentityRegistry,
    SealIdentityRegistryOptions,
    IdentityBinding,
    IdentityLookup,
    DefaultIdentityConfiguration,
} from "./identity-registry.js";
// The credential PilotSwarm's service sites (managed-identity blob store, PostgreSQL AAD auth, Foundry) use instead of
// DefaultAzureCredential. Startup only.
export {
    configureServiceCredential, ServiceCredentialError, SERVICE_CREDENTIAL_INVALID, SERVICE_CREDENTIAL_SEALED,
} from "./service-credential.js";
// The reader floor of this build (P3).
export { assertStoreReaderFloor, STORE_READER_GENERATION, STORE_READER_FLOOR_TOO_HIGH } from "./cms-migrator.js";
// Store lifecycle: runtime is verify-only; a new store comes from the initializer, an existing one changes only through
// the explicit operator migration (also the pilotswarm-store CLI).
export {
    initializeNewStore, migrateStore, storeStatus, liveExclusionCheck, verifyCmsStore, verifyFactsStore, verifyQueueStore,
    STORE_TRANSITION_TARGET, DUROXIDE_QUEUE_HISTORY, STORE_NOT_INITIALIZED, STORE_MIGRATION_PENDING, STORE_HISTORY_INVALID,
    STORE_HISTORY_UNREADABLE, STORE_TRANSITION_INCOMPLETE, STORE_NOT_NEW, STORE_EXCLUSION_FAILED, STORE_TRANSITION_MISMATCH,
    STORE_TRANSITION_LOCK_LOST, STORE_MIGRATION_INVALID,
    type StoreDestinations, type StoreDestinationInput, type ResolvedDestination, type InitializeNewStoreOptions,
    type MigrateStoreOptions, type StoreLifecycleResult, type StoreExclusionCheck, type ExclusionCheckContext,
    type ExclusionCheckResult, type LiveExclusionOptions,
} from "./store-lifecycle.js";
// The retired PILOTSWARM_USER_SESSION_* settings (refused at startup) and the session-interaction helper.
export {
    USER_SESSION_SETTING_PREFIX, USER_SESSION_SETTINGS_RETIRED, assertNoUserSessionSettings, sessionInteractionPermits, WORKFLOWS_NOT_AS_YOU,
    type InteractionParty, type UserSessionInteraction, type UserSessionSettings,
} from "./user-session-settings.js";
// What a session may use: the feature policy its bound identity declares (registerIdentity policy.features).
export {
    DEFAULT_IDENTITY_FEATURES, RESTRICTIVE_IDENTITY_FEATURES, type IdentityFeaturePolicy, type IdentityFeatures, type IdentitySessionPolicy,
} from "./identity-registry.js";
export {
    sessionIdentityFeatures, registeredIdentityFeatures, catalogSessionFeatures, ownerBoundIdentitiesFeatures, canvasScriptIdentityIds,
    type StoredIdentityRef,
} from "./identity-features.js";
export {
    IDENTITY_TOOL_CONTEXTS,
    IDENTITY_DENIED_TOOLS,
    explicitToolCredentialClass,
    toolCredentialClass,
    isIdentityDeniedTool,
    identityToolRoute,
    identityToolPolicy,
    identityRouteRefusal,
} from "./identity-tool-policy.js";
export type { IdentityToolPolicyContext, IdentityToolFlags, IdentityToolRoute, IdentityToolCredentialClass } from "./identity-tool-policy.js";
export type { SessionIdentity, SessionIdentityMode, SessionIdentityCatalog, IdentityAccess } from "./identity-sessions.js";
export {
    sealIdentityToken,
    openIdentityToken,
    keyProviderFromEnv,
    identityTokenConfigFromEnv,
    identityTokenHandoffBinding,
    isAuthenticIdentityTokenKeyProvider,
    IDENTITY_TOKEN_DECRYPT_FAILED,
    IDENTITY_TOKEN_KEY_PROVIDER_REFUSED,
    IDENTITY_TOKEN_KEY_PROVIDER_MISSING,
    IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE,
    IDENTITY_TOKEN_BINDING_INVALID,
    IDENTITY_TOKEN_KEY_PROVIDER_ENV,
    IDENTITY_TOKEN_KEY_ID_ENV,
    IDENTITY_TOKEN_KEY_VAULT_HOST_ENV,
    IDENTITY_TOKEN_KEY_NAME_ENV,
    IDENTITY_TOKEN_KEY_VERSIONS_ENV,
    IDENTITY_TOKEN_LIVE_ENV,
    IDENTITY_TOKEN_LIVE_DISABLED,
    IDENTITY_TOKEN_VAULT_CLIENT_ID_ENV,
    IDENTITY_TOKEN_PORTAL_VAULT_CLIENT_ID_ENV,
    IDENTITY_TOKEN_WORKER_VAULT_CLIENT_ID_ENV,
} from "./identity-token-crypto.js";
export {
    identityTokenProfile,
    IDENTITY_TOKEN_TENANT_ID_ENV,
    IDENTITY_TOKEN_CLIENT_ID_ENV,
    IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED,
} from "./identity-token-profile.js";
export {
    createIdentityTokenBroker,
    IDENTITY_TOKEN_APPROVAL_EVENT,
    IDENTITY_TOKEN_NOT_IDENTITY_TREE,
    IDENTITY_TOKEN_APPROVAL_TIMEOUT,
    IDENTITY_TOKEN_APPROVAL_DENIED,
    IDENTITY_SIGNIN_EXPIRED,
    IDENTITY_SIGNIN_PENDING,
    IDENTITY_TOKEN_PENDING_TTL_MS,
    IDENTITY_TOKEN_STORE_UNAVAILABLE,
    IDENTITY_TOKEN_REVOKED,
} from "./identity-token-broker.js";
export { checkDelegatedTokenClaims, identityTokenClaimsOf, IDENTITY_TOKEN_CLAIMS_REFUSED } from "./identity-token-claims.js";
export {
    createDelegatedCredentialRegistry,
    delegatedCredentialProviders,
    bearerCredential, encodeDelegatedCredential, decodeDelegatedCredential, DELEGATED_CREDENTIAL_ENVELOPE_VERSION,
    requireSynchronousPolicyResult, IDENTITY_TOKEN_POLICY_ASYNC,
    IDENTITY_TOKEN_PROVIDER_UNKNOWN,
    IDENTITY_TOKEN_CREDENTIAL_UNSUPPORTED,
} from "./identity-credential-provider.js";
export type {
    DelegatedCredential,
    DelegatedCredentialProvider,
    DelegatedCredentialRegistry,
    CredentialTarget,
    CredentialOwner,
    ValidatedCredential,
    ResolvedCredentialTarget,
} from "./identity-credential-provider.js";
export {
    registerBuiltinDelegatedCredentialProviders,
    IDENTITY_CREDENTIAL_PROVIDERS_ENV,
    createEntraDelegatedCredentialProvider,
    resolveEntraTarget,
    entraSubjectOf,
    ENTRA_PROVIDER_ID,
} from "./identity-providers/index.js";
export type { EntraProviderOptions } from "./identity-providers/index.js";
export { credentialTargetOf, identityTokenTargetBinding } from "./identity-token-resources.js";
export { resolveIdentityTokenResources, getIdentityTokenResource, identityTokenResourceForAudience, IDENTITY_TOKEN_RESOURCES_ENV, IDENTITY_TOKEN_RESOURCE_INVALID, IDENTITY_TOKEN_RESOURCE_UNKNOWN } from "./identity-token-resources.js";
export { createPgIdentityTokenStore, checkIdentityTokenLogin, IDENTITY_TOKEN_LOGIN_BYPASSES_RLS, sanitizeIdentityTokenRequestedScope, IDENTITY_TOKEN_REQUEST_NOT_FOUND, IDENTITY_TOKEN_HANDOFF_MAX_TTL_MS } from "./identity-token-store.js";
export {
    IDENTITY_TOOL_NOT_SUPPORTED, IDENTITY_RATE_LIMITED, IDENTITY_TOOL_CONTEXT_SYMBOL,
    IDENTITY_DELEGATED_URL_INVALID, IDENTITY_DELEGATED_REQUEST_FAILED, IDENTITY_DELEGATED_RESPONSE_TOO_LARGE,
    IDENTITY_USER_FETCH_DEFAULT_MAX_RESPONSE_BYTES, IDENTITY_USER_FETCH_DEFAULT_TIMEOUT_MS,
    IdentityUserFetchError, createIdentityUserFetch, createIdentityUserAccess, currentIdentityUserFetch,
} from "./identity-user-fetch.js";
export type { IdentityToolContext, IdentityUserFetch, IdentityUserFetchRequest, IdentityUserFetchInit, IdentityUserGetToken, IdentityUserGetTokenOptions, IdentityUserAccessToken } from "./identity-user-fetch.js";
export {
    IDENTITY_STAMP_CREDENTIAL_REFUSED, IdentityStampCredentialError, assertNoStampCredentialInIdentityTree, isInIdentityTree, runInIdentityTree,
} from "./identity-stamp-guard.js";
export { IDENTITY_TOOL_AUDIT_ENV, IDENTITY_TOOL_AUDIT_INVALID, parseIdentityToolAudit, createMemoryIdentityToolCallStore, createPgIdentityToolCallStore,
    identityToolCallView, IDENTITY_TOOL_CALLS_DEFAULT_LIMIT, IDENTITY_TOOL_CALLS_MAX_LIMIT } from "./identity-tool-audit.js";
export type { IdentityToolAuditMode, IdentityToolCallRow, IdentityToolCallStore, IdentityToolCallFilter, IdentityToolCallView } from "./identity-tool-audit.js";
export {
    REDACTED,
    IdentitySecret,
    identitySecret,
    redactIdentitySecrets,
    redactErrorMessage,
    registerSensitiveKey,
    installIdentityRedaction,
    maybeInstallIdentityRedaction,
    createRedactingSpanExporter,
    createRedactingSpanProcessor,
    RETIRED_KEY_MS,
} from "./identity-secret-redaction.js";
export type {
    FactStore,
    FactRecord,
    StoreFactInput,
    StoredFactResult,
    ReadFactsQuery,
    DeleteFactInput,
    DeletedFactResult,
    DeletedFactsResult,
    FactsStatsRow,
    FactsTombstoneStats,
    ForcePurgeFactsInput,
    FactsNamespace,
    AccessContext,
    SetFactsCrawledInput,
    SetFactsCrawledScopeKey,
    EnhancedFactStore,
    FactsCapabilities,
    SearchMode,
    SearchWeights,
    SearchOpts,
    SimilarOpts,
    ScoredFact,
    SearchResult,
    EmbedderStatus,
    EmbedderLoopStatus,
    EmbeddingEndpointConfig,
} from "./facts-store.js";
// Graph store contract (optional, separately injected — enhancedfactstore 07 D2)
export { isGraphStore, scopeKeyAccessible, DEFAULT_GRAPH_NAMESPACE } from "./graph-store.js";
export type {
    GraphStore,
    GraphNodeInput,
    GraphEdgeInput,
    GraphNodeQuery,
    GraphEdgeQuery,
    GraphNamespaceQuery,
    GraphNodeRef,
    GraphNodeHit,
    GraphEdgeRef,
    GraphEdgeHit,
    GraphEvidenceRemovalResult,
    SubGraph,
    GraphNamespaceFrontmatter,
    GraphNamespaceInfo,
    GraphNamespaceInput,
    GraphNamespaceListQuery,
    GraphNamespaceDeleteResult,
} from "./graph-store.js";
export type {
    SessionStateStore,
    SessionMetadata,
    ArtifactStore,
    ArtifactMetadata,
    ArtifactDownloadResult,
    ArtifactUploadOptions,
    ArtifactCopyOptions,
    ArtifactEncoding,
    ArtifactSource,
} from "./session-store.js";
export type {
    PilotSwarmClientOptions,
    PilotSwarmWorkerOptions,
    ManagedSessionConfig,
    PilotSwarmSessionStatus,
    PilotSwarmSessionInfo,
    SessionOwnerInfo,
    SessionContextUsage,
    SessionCompactionSnapshot,
    TurnAction,
    TurnResult,
    CapturedEvent,
    UserInputRequest,
    UserInputResponse,
    UserInputHandler,
    CommandMessage,
    CommandResponse,
    OrchestrationInput,
    SubAgentEntry,
    SessionPolicy,
    SendAttachmentInput,
    PromptAttachmentRef,
    SessionWorkspace,
    SessionWorkspaceExtra,
    WorkspaceExtraAttach,
    WorkspaceAdopt,
    WorkspaceRoot,
    WorkspaceAttachRequest,
    WorkspaceAttachResult,
    WorkspaceProvider,
    WorkspaceFolderToShow,
    WorkspaceFoldersToShowRequest,
    WorkspaceDefaults,
    WorkspaceDefaultFolder,
    WorkspaceDefaultsContext,
    WorkspaceReleaseReason,
    WorkspaceReleaseRequest,
    // Session turn control (Stop and Steer through the CMS)
    StopTurnResult,
    StopTurnOptions,
    SteerTurnOptions,
    SteerTurnResult,
    TurnControlCaller,
    TurnControlKind,
    TurnControl,
    TurnControlOutcome,
    TurnControlRefusal,
    TurnControlAddResult,
    TurnStartResult,
    TurnLookInput,
    TurnLookRow,
    TurnEndKind,
    TurnEndResult,
    TurnStartRecord,
    LateSteer,
    CarriedSteersCloseReason,
    UserSteerEventData,
    UserStopEventData,
    ControlOutcomeEventData,
    SteerConfirmedEventData,
    CarriedSteersClosedEventData,
    PilotSwarmToolInvocationContext,
    WorkflowScriptInvocation,
    SessionWorkspaceSandboxFolderView,
    SessionWorkspaceSandboxProjection,
} from "./types.js";
export {
    TURN_CONTROL_EVENT_TYPES,
    TURN_CONTROL_CHANNEL,
    TURN_CONTROL_MAX_OPEN,
    TURN_CONTROL_LOOK_INTERVAL_MS,
    TURN_CONTROL_OUTCOME_POLL_MS,
    TURN_CONTROL_STOP_TIMEOUT_MS,
    STEERING_FEATURE_KEY,
    CARRIED_STEERS_WAKE_PROMPT,
    acceptsTurnControl,
    TurnControlUnavailableError,
} from "./turn-control-contract.js";
export { TURN_CONTROL_CAPABILITY, TOOLS_SANDBOX_CAPABILITY } from "./activity-routing.js";
export {
    IMAGE_ATTACHMENT_CONTENT_TYPES,
    ATTACHMENT_MAX_BYTES,
    ATTACHMENTS_MAX_COUNT,
    ATTACHMENTS_MAX_TOTAL_BYTES,
    sanitizePromptAttachmentRefs,
    WORKSPACE_ERROR_CODES,
    SYSTEM_SESSION_PROTECTED,
    SYSTEM_AGENT_LOADED,
    systemSessionSharingError,
    isSystemSessionSharingRefusal,
} from "./types.js";
// Session workspaces
export { validateWorkspaceText, validateManagedWorkspaceExtraNames, isReservedDependencyExtraName, sameWorkspace, sameWorkingFolder, mergeWorkspaceChange, MAX_WORKSPACE_EXTRAS } from "./workspace-check.js";
export { createBuiltInWorkspaceProvider, combineWorkspaceProviders, applyWorkspaceDefaults, prepareWorkspace } from "./workspace.js";
export {
    DEFAULT_WORKSPACE_FILE_MAX_BYTES,
    WORKSPACE_FILE_ERROR_CODES,
    WORKSPACE_FILE_OPS,
    WORKSPACE_FILES_CHANGED_EVENT,
    WORKSPACE_FILES_CHANGING_EVENT,
    WORKSPACE_FILES_NOTED_EVENT,
    workspaceFileChangesNote,
    workspaceFileErrorStatus,
    workspaceFileFolders,
    workspaceFilesConfigFromEnv,
} from "./workspace-files.js";
export type { WorkspaceFileCall, WorkspaceFileChange, WorkspaceFileFolder, WorkspaceFilesConfig } from "./workspace-files.js";
export {
    CANVAS_WS_ERROR_CODES,
    canvasCommandsConfigFromEnv,
    canvasGlobMatch,
    normalizeCanvasWorkspaceManifest,
} from "./canvas-workspace.js";
export type { CanvasCommand, CanvasCommandParam, CanvasCommandsConfig, CanvasWorkspaceDeclaration } from "./canvas-workspace.js";
export { loadExtensionModules, parseExtensionModules, type ExtensionModuleContext } from "./extension-modules.js";

// Skills loader
export { loadSkills, loadSkillsSync, composeDeclaredSkillsPrompt } from "./skills.js";
export { loadAgentFiles, systemAgentUUID, systemChildAgentUUID, listBundledAgentNames, agentSupportsDirectStart } from "./agent-loader.js";
export { loadMcpConfig, mcpAllowlistAdmits, listRestrictedMcpServerNames, listDeploymentMcpServerNames, mcpServerIdentities, MCP_IDENTITY_CONTEXTS_VERSION } from "./mcp-loader.js";
export { runAsMeAdmittingPaths } from "./identity-mcp-paths.js";
export { identityEligibility, staticIdentitySupport, buildIdentityEligibilitySnapshot, publishIdentityEligibility } from "./identity-eligibility.js";
export type { IdentitySupportSource, IdentityEligibility, IdentityEligibilityOptions, IdentityEligibilitySnapshot, IdentityEligibilityPublisher } from "./identity-eligibility.js";
export { runAsMeEligibility, ownerBoundIdentityIds, staticRunAsMeSupport, runAsMeBlockerSummary, buildRunAsMeEligibilitySnapshot, runAsMeEligibilityFromSnapshot, identityAgentLimit, RUN_AS_ME_SNAPSHOT_SCHEMA, RUN_AS_ME_WORKER_CHECK, runAsMeCopyKey, runAsMeWorkerFence } from "./identity-eligibility.js";
export type { RunAsMeAgentDef, RunAsMeBlocker, RunAsMeCatalogEntry, RunAsMeEligibility, RunAsMeEligibilityFlags, RunAsMeEligibilityOptions, RunAsMeSupport, RunAsMeSupportSource, RunAsMeToolContext, RunAsMeAgentEligibility, RunAsMeEligibilitySnapshot, RunAsMeWorkerFence } from "./identity-eligibility.js";
export type { RunAsMeAdmission, RunAsMeAgent, RunAsMeCatalogServer, RunAsMePath, RunAsMePathKind } from "./identity-mcp-paths.js";
export {
    readCanvasKv, writeCanvasKv, validateCanvasKvKey, canvasKvGlobMatches, resolveCanvasKvViewer, decideCanvasKvWrite,
    CanvasKvError, CANVAS_KV_KEY_MAX, CANVAS_KV_VALUE_MAX_BYTES, CANVAS_KV_MAX_KEYS, CANVAS_KV_MAX_BYTES, CANVAS_KV_LIST_PAGE,
} from "./canvas-kv.js";
export type { CanvasKvPrincipal, CanvasKvEntry, CanvasKvMe, CanvasKvBy, CanvasKvWriteOp, CanvasKvWriteResult, CanvasKvReadResult, CanvasKvStore } from "./canvas-kv.js";
export { publishCanvasApp, findCanvasApp, rankCanvasAppHits, CANVAS_APP_DESCRIPTION_MIN } from "./canvas-app-catalog.js";
export type { CanvasAppCatalogDeps, PublishCanvasAppArgs, CanvasAppHit } from "./canvas-app-catalog.js";
export { CANVAS_LIVE_STATE_MAX_BYTES, canvasArtifactFilename, normalizeCanvasSlot, latestCanvasEventData, latestCanvasRev } from "./canvas-support.js";
export { buildCanvasAppCatalogRecord, normalizeCanvasAppInterface, CANVAS_APP_NAME_RE, CANVAS_INTERFACE_MAX_BYTES } from "./canvas-app-manifest.js";
export type { CanvasAppInterface } from "./canvas-app-manifest.js";
export type { McpAllowlistAgent } from "./mcp-loader.js";
export type { Skill } from "./skills.js";
// Local-mode user principal constant (Admin Console / per-user GitHub Copilot key)
export { LOCAL_DEFAULT_USER_PRINCIPAL } from "./session-owner-utils.js";
// Sweeper Agent tools
export { createSweeperTools } from "./sweeper-tools.js";
// Fact tools
export { createFactTools } from "./facts-tools.js";
export { createGraphTools } from "./graph-tools.js";
// Inspect tools (read_agent_events, etc.)
export { createInspectTools } from "./inspect-tools.js";
export { createProviderTools, holdsProviderTools, PROVIDER_TOOL_NAMES } from "./provider-tools.js";
export {
    MODEL_DEFAULT_PURPOSES, MODEL_DEFAULT_PURPOSE_NAMES, MODEL_DEFAULT_SCOPES, DEFAULT_MODEL_DEFAULT_PURPOSE,
    modelDefaultPurposesDescription, modelDefaultSetter, modelDefaultUserOverride,
} from "./model-default-purposes.js";
export type {
    ModelDefaultPurpose, ModelDefaultPurposeSpec, ModelDefaultScope, ModelDefaultSetter,
} from "./model-default-purposes.js";
export { ProviderStore, ProviderError } from "./provider-store.js";
export { bootstrapProviders, buildRuntimeRegistry, loadProviderTypes, resolveDecisionProviderCredential,
    resolveQualifiedDecisionProviderCredential } from "./provider-catalog.js";
// Resource Manager Agent tools
export { createResourceManagerTools } from "./resourcemgr-tools.js";
// Model providers
export { loadModelProviders, loadModelProviderTypes, ModelProviderRegistry } from "./model-providers.js";
export { providerTypeUsesWorkloadIdentity, toSdkProviderType } from "./model-providers.js";
// Workload Identity Federation — a provider type that stores no key and mints
// a short-lived token per request from the identity the worker already holds.
export {
    AnthropicWifCredentials, anthropicWifCredentials, attachWorkloadIdentity,
    readAnthropicWifSettings, resetAnthropicWifCredentials, WifExchangeError,
} from "./wif-credentials.js";
export type { AnthropicWifSettings, WifIdentitySource, WifSettingsResult } from "./wif-credentials.js";
export { resolveRuntimeModelSelection, firstRuntimeModel, resolveClusterDecisionCapability, resolveRuntimeDecisionModelSelection } from "./provider-catalog.js";
export type { RuntimeModelSelection, RuntimeModelResolutionSource, ClusterDecisionCapability, RuntimeDecisionModelSelection } from "./provider-catalog.js";
// A BYOK reasoning effort rides on the provider baseUrl as a path prefix —
// exported so the proxy that strips it (grimfanda
// deploy/openai-compat-proxy.mjs) has one place to read the contract from.
export {
    REASONING_EFFORT_PATH_PREFIX,
    applyReasoningEffortToProviderConfig,
    decodeReasoningEffortFromBaseUrl,
    encodeReasoningEffortInBaseUrl,
} from "./model-providers.js";
export type { ModelEntry, ModelDescriptor, DecisionModelEntry, DecisionModelDescriptor, ModelProviderConfig, ModelProvidersFile, ProviderType, ResolvedProvider, ReasoningEffort, ContextTier, ToolCatalogCapability } from "./model-providers.js";
export { composeSystemPrompt, extractPromptContent, mergePromptSections } from "./prompt-layering.js";
export type { PromptLayeringKind } from "./prompt-layering.js";
export {
    buildSchemaIdentifier,
    renderPromptLayerManifest,
    buildPromptLayersEventPayload,
} from "./prompt-layers.js";
export type {
    PromptLayerDescriptor,
    PromptLayerKind,
    PromptLayerType,
    PromptLayersEventPayload,
} from "./prompt-layers.js";
export {
    normalizeWakeOn,
    readWakeOn,
    classifyChildUpdate,
    shouldWakeParentForChildUpdate,
    shouldWakeParentForChildDigest,
    isHeartbeatText,
    DEFAULT_CHILD_WAKE_POLICY,
} from "./child-notifications.js";
export type {
    ChildWakePolicy,
    ChildUpdateClassification,
    ChildUpdateSnapshot,
    ParentWakeDecisionInput,
    ParentWakeDecision,
} from "./child-notifications.js";
export {
    normalizeCronAtInput,
    computeCronAtNextFire,
    classifyRecurrence,
    isValidTimezone,
    describeCronAt,
} from "./cron-at.js";
export type {
    CronAtSchedule,
    CronAtInput,
    CronAtNextFire,
    CronAtNormalizeResult,
    CronAtRecurrence,
} from "./cron-at.js";

// Debug utilities
export {
    exchangeClusteredStrategy,
    listSelectionStrategies,
    registerSelectionStrategy,
    resolveSelectionStrategy,
    scoreByExchangeProximity,
    selectTranscript,
} from "./transcript-selection.js";
export type {
    SelectableMessage,
    SelectionElision,
    SelectionOptions,
    SelectionResult,
    TranscriptSelectionStrategy,
} from "./transcript-selection.js";

export { SessionDumper } from "./session-dumper.js";

// ─── Agent packages (docs/proposals/agent-packages.md) ───────────
export {
    agentPackagesArtifactSessionId,
    agentPackageArtifactFilename,
    agentPackageTarSha256,
    isValidSemver,
    compareSemver,
    normalizeAgentName,
    packAgentPackage,
    readAgentPackageTarGz,
    extractAgentPackageTarGz,
    validateAgentPackageDir,
    // A manifest-layout package only validates against its staged canonical
    // tree, so any caller validating before publish needs to stage first —
    // otherwise it reports failures that publishing would have resolved.
    stageAgentPackageDir,
    AGENT_PACKAGE_MAX_COMPRESSED_BYTES,
} from "./agent-package-format.js";
export type {
    AgentPackageIssue,
    AgentPackageManifest,
    AgentPackageValidation,
    PackedAgentPackage,
} from "./agent-package-format.js";
export {
    publishAgentPackageDir,
    publishPackedAgentPackage,
    fetchAgentPackageTarGz,
    deleteAgentPackageEverywhere,
    AgentPackageValidationError,
} from "./agent-package-service.js";
export type { PublishOutcome } from "./agent-package-service.js";
export {
    installAgentPackages,
    loadAgentPackageTools,
} from "./agent-package-installer.js";
export type {
    AgentPackageInstallResult,
    InstalledAgentPackage,
} from "./agent-package-installer.js";
export type {
    WorkerRow,
    WorkerPhase,
    WorkerHeartbeatInput,
    EffectiveDirective,
    FleetDirectiveRow,
    AgentPackageScope,
    AgentPrincipal,
    AgentPackageSummary,
    AgentPackageDetail,
    AgentPackageContributor,
    AgentPackageEditorInfo,
    AgentPackageVersionRow,
    AgentPackageInstallEntry,
    AgentWorkerStateRow,
    PublishAgentPackageInput,
    PublishAgentPackageResult,
} from "./cms.js";

// Re-export defineTool from Copilot SDK for convenience
export { defineTool } from "@github/copilot-sdk";
export { createToolFactsAccessor, TOOL_PRIVATE_FACT_PREFIX } from "./tool-facts-accessor.js";
export type { ToolFactsAccessor, ToolFactsScope, ToolFactsScopeOptions } from "./tool-facts-accessor.js";
export { normalizeToolOnlyPrefixes, isToolOnlyFactKey } from "./facts-tools.js";

export type { NativeTaskTools, NativeTaskName } from "./native-task-policy.js";

// ToolsSandbox provider contract & built-in Null direct implementation
export {
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    DEFAULT_TOOLS_SANDBOX_SELECTION,
    TOOLS_SANDBOX_COMPUTE_STATES,
    TOOLS_SANDBOX_PROVIDER_ERROR_CODES,
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    TOOLS_SANDBOX_SERVICE_ERROR_CODES,
    ToolsSandboxProviderError,
    isToolsSandboxProviderError,
    ToolsSandboxError,
    isToolsSandboxError,
    isValidToolsSandboxIdentifier,
    SANDBOX_HOME_FOLDER,
    sandboxHomeFolder,
    isValidToolsSandboxOwnerSubject,
    isValidToolsSandboxOwnerId,
    buildToolsSandboxCatalogRef,
    validateToolsSandboxCatalog,
    validateToolsSandboxSelection,
    resolveToolsSandboxSelection,
    requireStoredToolsSandboxSelection,
    canonicalizeJsonRfc8785,
    computeToolsSandboxInputHash,
    MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH,
    MAX_TOOLS_SANDBOX_WHEN_TO_CHOOSE_LENGTH,
    MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINES,
    MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINE_LENGTH,
    toPublicToolsSandboxProfile,
    validateToolsSandboxProfile,
    computeToolsSandboxBuiltInToolsDigest,
    buildToolsSandboxProfileSnapshot,
    checkToolsSandboxProfileRepinCompatibility,
    checkToolsSandboxSameRevisionCompatibility,
    verifyToolsSandboxProfileRepin,
    validateToolsSandboxAcquired,
    validateManagedCallEnvelope,
    assertCallRefMatchesHandle,
    validateWorkspaceSandboxCapabilities,
} from "./tools-sandbox.js";
export {
    VERIFIED_READ_ONLY_BUILT_IN_TOOLS,
    POWERSHELL_BUILT_IN_TOOL_NAMES,
    BASH_BUILT_IN_TOOL_NAMES,
    PROTECTED_CLIENT_BUILTIN_NAMES,
    WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES,
    DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES,
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    MANAGED_SANDBOX_READ_OUTPUT_TOOL,
    MANAGED_SANDBOX_CANCEL_CALL_TOOL,
    DEFAULT_TOOLS_SANDBOX_MAX_CATALOG_BYTES,
    EMPTY_MANAGED_TOOL_SCHEMA,
    READ_ONLY_NATIVE_TASK,
    listNamesTool,
    mcpToolNames,
    computeToolsSandboxCatalogDigest,
    isLocalStdioMcpServer,
    selectToolsSandboxToolFamily,
    buildToolsSandboxRoutingTable,
    prepareManagedToolsForSdkVersion,
    negotiateToolsSandboxCatalog,
    resolveNativeTaskSandboxAccess,
    filterManagedCustomAgents,
    formatManagedToolResultForModel,
    encodeInjectiveSourceCallId,
    deriveInjectiveAgentCallId,
    deriveInjectiveWorkflowCallId,
    resolveChildToolsSandboxInheritance,
    rejectChildToolsSandboxOverride,
    toToolsSandboxBinding,
} from "./tools-sandbox-routing.js";
export {
    TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES,
    TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS,
    TOOLS_SANDBOX_MAX_TOOL_DEFINITION_BYTES,
    TOOLS_SANDBOX_MAX_TOOL_DESCRIPTION_BYTES,
    checkToolsSandboxToolOffer,
    findToolsSandboxToolDefinitionProblem,
    type ToolsSandboxToolDefinitionProblem,
    type ToolsSandboxToolOffer,
} from "./tools-sandbox-tool-definitions.js";
export type {
    CatalogToolDescriptor,
    ManagedMcpToolCandidate,
    ManagedCustomAgentLike,
    FilteredManagedCustomAgents,
    MissingAgentTool,
    RegisteredToolCandidate,
    ToolsSandboxOs,
    ToolsSandboxToolFamily,
    ToolsSandboxExecutorCapabilities,
    ToolsSandboxSessionBindingView,
    ToolsSandboxToolRoute,
    RefusedToolEntry,
    BuildToolsSandboxRoutingTableInput,
    ToolsSandboxRoutingTable,
    NegotiateToolsSandboxCatalogInput,
    ResolveNativeTaskSandboxAccessInput,
    ResolveNativeTaskSandboxAccessResult,
    ResolveChildToolsSandboxInheritanceInput,
    ChildToolsSandboxInheritance,
} from "./tools-sandbox-routing.js";
export {
    workerPathToWindowsSandboxPath,
    findOverlappingWorkerRoots,
    translateWindowsSandboxPathForWorker,
    verifyWindowsSandboxDirFdCase,
    verifyWindowsSandboxWorkerPathCase,
} from "./tools-sandbox-windows-path.js";
export type {
    TranslateWindowsSandboxPathOptions,
    TranslateWindowsSandboxPathResult,
} from "./tools-sandbox-windows-path.js";
export {
    ToolsSandboxDispatcher,
    encodeToolsSandboxSourceCallId,
    computePinnedContextDigest,
    extractWritableCheckoutRefs,
    hashEffectiveGrants,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "./tools-sandbox-journal.js";
export type {
    ManagedToolCallStatus,
    ManagedToolCallJobState,
    ManagedToolCallKey,
    ManagedToolCallPinnedContext,
    ManagedToolCallRecord,
    RecordPendingManagedToolCallInput,
    RecordPendingManagedToolCallResult,
    CompleteManagedToolCallInput,
    ManagedToolCallJournalStore,
    ToolsSandboxAuthorityBindingRow,
    ToolsSandboxAuthoritySandboxRow,
    ToolsSandboxAuthorityStore,
    ToolsSandboxWriterLeaseState,
    ToolsSandboxWriterReleaseProof,
    ToolsSandboxWriterHolder,
    ToolsSandboxWriterLeaseRecord,
    ReserveToolsSandboxWritersResult,
    ToolsSandboxWriterLeaseStore,
    ToolsSandboxDispatcherOptions,
    DispatchManagedCallInput,
    ReconcileOutstandingCallsInput,
    ReconciledCallEntry,
    ReconcileOutstandingCallsResult,
} from "./tools-sandbox-journal.js";
export {
    createToolsSandboxControlChannel,
} from "./tools-sandbox-control.js";
export type {
    ToolsSandboxControlChannelOptions,
    RunControlCommandInput,
    ToolsSandboxControlChannel,
} from "./tools-sandbox-control.js";
export type {
    ToolsSandboxSelection,
    ToolsSandboxComputeState,
    CreateSessionWithTools,
    AdminContributionPrincipal,
    AdminContributionOperation,
    AdminContributionField,
    AdminContributionColumn,
    AdminContributionAction,
    AdminContributionTable,
    AdminContributionView,
    AdminContribution,
    ToolsSandboxHostExtensions,
    ToolsSandboxMode,
    ToolsSandboxMemberRole,
    ToolsSandboxProfile,
    ToolsSandboxPublicProfile,
    ToolsSandboxProfileSnapshot,
    ToolsSandboxBinding,
    ToolsSandboxFolder,
    ToolsSandboxDirectory,
    ToolsSandboxWorkspace,
    ToolsSandboxMemberIdentity,
    ToolsSandboxMember,
    ToolsSandboxCatalogTool,
    ToolsSandboxCatalog,
    ToolsSandboxAcquireIntent,
    ToolsSandboxAcquireRequest,
    ToolsSandboxManagedHandle,
    ToolsSandboxAcquired,
    ToolsSandboxIdentity,
    ToolsSandboxReleaseRequest,
    ToolsSandboxReleaseSessionRequest,
    ToolsSandboxStopRequest,
    ToolsSandboxProviderContext,
    ToolsSandboxSweepRequest,
    ToolsSandboxCapabilitiesRequest,
    ToolsSandboxProvider,
    ToolsSandboxErrorCode,
    ToolsSandboxErrorInfo,
    ToolsSandboxServiceErrorCode,
    ToolsSandboxServiceErrorInfo,
    ToolsSandboxExecutionClass,
    ToolsSandboxJobTreeState,
    ToolsSandboxCallRef,
    ToolsSandboxCall,
    ToolsSandboxManagedCall,
    ToolsSandboxResult,
    ToolsSandboxManagedResult,
    ToolsSandboxLookup,
    ToolsSandbox,
    ToolsSandboxManaged,
    WorkspaceSandboxOwner,
    WorkspaceSandboxAttachRequest,
    WorkspaceSandboxDetachRequest,
    WorkspaceSandboxErrorCode,
    WorkspaceSandboxRefusal,
    WorkspaceSandboxFolderSpec,
    WorkspaceSandboxRetainRequest,
    WorkspaceSandboxRetainResult,
    WorkspaceSandboxTarget,
    WorkspaceSandboxDescribeRequest,
    WorkspaceSandboxDescribeResult,
    WorkspaceSandboxReleaseRequest,
    WorkspaceSandboxReleaseResult,
    ResolveToolsSandboxSelectionInput,
    AssertCallRefMatchesHandleOptions,
} from "./tools-sandbox.js";
export {
    NullToolsSandbox,
    NullToolsSandboxProvider,
    ToolsSandboxProviderRegistry,
} from "./null-tools-sandbox.js";
export type {
    DirectToolsSandboxExecutor,
    DirectToolsSandboxResolver,
    NullToolsSandboxProviderOptions,
    RegisteredToolsSandboxProfile,
    ToolsSandboxProviderRegistryView,
} from "./null-tools-sandbox.js";
export { openToolsSandboxProviderStorage } from "./extension-storage-pg.js";
export type {
    ExtensionStorage,
    ExtensionStorageCommit,
    ExtensionStorageCommitResult,
    ExtensionStorageEntry,
    ExtensionStorageKey,
    ExtensionStorageValue,
} from "./extension-storage.js";
export {
    ToolsSandboxCleanupProcessor,
    createSharedToolsSandboxWithRetention,
} from "./tools-sandbox-cleanup.js";
export type {
    ToolsSandboxCleanupScope,
    ToolsSandboxCleanupStatus,
    ToolsSandboxCleanupPayload,
    ToolsSandboxCleanupItem,
    ToolsSandboxCleanupFailureInfo,
    ToolsSandboxCleanupSummary,
    ToolsSandboxCleanupStore,
    ToolsSandboxCleanupProcessorOptions,
    ToolsSandboxCleanupBatchResult,
    CreateSharedToolsSandboxWithRetentionInput,
} from "./tools-sandbox-cleanup.js";
export {
    TOOLS_SANDBOX_DEPLOYMENT_DEFAULT_OWNER_ID,
    canonicalToolsSandboxOwnerId,
    tryCanonicalToolsSandboxOwnerId,
} from "./cms.js";
export type {
    ToolsSandboxMembershipState,
    ToolsSandboxRevocationReason,
    ToolsSandboxCheckoutLeaseState,
    ToolsSandboxCheckoutReleaseProof,
    ResolvedToolsSandboxProfileRef,
    ToolsSandboxRow,
    SessionSandboxBindingRow,
    CheckoutWriterLeaseRow,
    ToolsSandboxBackfillCheck,
    ReserveSharedToolsSandboxInput,
    ReserveSharedToolsSandboxResult,
    BeginToolsSandboxAcquireResult,
    ReportToolsSandboxAllocationLostResult,
    CmsCheckoutWriterLeaseStoreAdapter,
} from "./cms.js";
export {
    normalizeWorkspaceSandboxOwner,
    workspacePersonFolderName,
    sameWorkspaceSandboxOwner,
    assertAuthorizedWorkspaceSandboxOwner,
    assertProviderSupportsWorkspaceRef,
    isOpaqueWorkspaceRef,
    validateTransientEntryPatterns,
    matchesTransientEntryPattern,
    validateToolsSandboxFolder,
    validateToolsSandboxDirectory,
    validateToolsSandboxWorkspace,
    computeToolsSandboxWorkspaceRevision,
    workspacesMatchForSharedSandbox,
    retainWorkspaceForSandbox,
    describeWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    assertManagedCheckoutAccess,
    classifyWorkspaceGitOperation,
    resolveCheckoutWriterPlan,
    withCheckoutWriterReservation,
    createDescriptorFolderResolver,
    runCoordinatedPortalFileCall,
    runCoordinatedCanvasFileCall,
    runCoordinatedWorkspaceGitCall,
    runCoordinatedCanvasCommand,
} from "./tools-sandbox-workspace.js";
export type {
    CheckoutWriterLeaseState,
    CheckoutWriterHolder,
    CheckoutWriterHolderKey,
    CheckoutWriterLeaseRecord,
    ReserveCheckoutWritersRequest,
    ReserveCheckoutWritersResult,
    TransitionCheckoutWritersRequest,
    ReleaseCheckoutWritersProof,
    ReleaseCheckoutWritersRequest,
    CheckoutWriterLeaseStore,
    CheckoutWriterOperation,
    CheckoutWriterPlan,
} from "./tools-sandbox-workspace.js";
export {
    ADMIN_EXTENSIONS_PATH_PREFIX,
    RESERVED_CLIENT_TOOL_NAMES,
    normalizeAdminOperationKey,
    assertAdminContributionsNoCollisions,
    AdminContributionRegistry,
} from "./tools-sandbox-admin.js";
export type {
    SerializableAdminContributionOperation,
    SerializableAdminContribution,
    AdminContributionRouteBinding,
} from "./tools-sandbox-admin.js";
export {
    formatSandboxPerson,
    formatToolsSandboxOwnerId,
    sessionToolsSandboxForViewer,
    CatalogToolsSandboxManagementStore,
    ToolsSandboxManagementService,
} from "./tools-sandbox-management.js";
export type {
    ToolsSandboxCallerPrincipal,
    ToolsSandboxPersonAttribution,
    ToolsSandboxWorkspaceSummary,
    SessionToolsSandboxView,
    ToolsSandboxDefaultsView,
    ToolsSandboxProfilesResult,
    ToolsSandboxSummaryView,
    ToolsSandboxMemberView,
    ToolsSandboxDetailView,
    ToolsSandboxCreateReceipt,
    ToolsSandboxDetachResult,
    ToolsSandboxDeleteResult,
    ToolsSandboxComputeStopResult,
    ToolsSandboxRestartResult,
    ToolsSandboxEndedCall,
    ToolsSandboxRetireResult,
    SetToolsSandboxDefaultResult,
    ListAdminContributionsResult,
    InvokeAdminOperationResult,
    CreateToolsSandboxInput,
    SetToolsSandboxDefaultInput,
    DetachToolsSandboxSessionInput,
    DeleteToolsSandboxInput,
    RestartToolsSandboxInput,
    StopToolsSandboxComputeInput,
    RetireToolsSandboxInput,
    InvokeAdminOperationInput,
    StoredToolsSandboxRecord,
    StoredSessionSandboxBindingRecord,
    StoredToolsSandboxCleanupItem,
    ToolsSandboxManagementStore,
    ToolsSandboxManagementServiceOptions,
} from "./tools-sandbox-management.js";
export {
    TOOLS_SANDBOX_SELECTION_VARIANTS,
    TOOLS_SANDBOX_SELECTION_SCHEMA,
    TOOLS_SANDBOX_ADMIN_AGENT_IDS,
    holdsToolsSandboxAdminTools,
    TOOLS_SANDBOX_OPERATION_NAMES,
    TOOLS_SANDBOX_OPERATION_SPECS,
    TOOLS_SANDBOX_TOOL_NAMES,
    TOOLS_SANDBOX_SPECIFIC_ERROR_CODES,
    TOOLS_SANDBOX_ALLOWED_ERROR_CODES,
    isToolsSandboxCodedError,
    getToolsSandboxOperationSpec,
    formatToolsSandboxError,
    assertKnownToolsSandboxArgs,
    runToolsSandboxOperation,
    createToolsSandboxTools,
} from "./tools-sandbox-tools.js";
export type {
    ToolsSandboxOperationName,
    ToolsSandboxJsonSchemaProperty,
    ToolsSandboxToolParametersSchema,
    ToolsSandboxOperationSpec,
    ToolsSandboxErrorEnvelope,
    CreateToolsSandboxToolsOptions,
} from "./tools-sandbox-tools.js";
