/**
 * Types and constants for PilotSwarm durable webhooks, capability signal endpoints,
 * provider connectors (GitHub, Azure DevOps), trusted bindings, session templates,
 * coalescing, receipts, replay, retention, and metrics.
 *
 * @module
 */
import type { ContextTier, ReasoningEffort } from "./model-providers.js";
import type { SessionVisibility } from "./cms.js";
import type { SessionWorkspace } from "./types.js";

export type WebhookProvider = "github" | "ado";

export const WEBHOOK_PROVIDERS = ["github", "ado"] as const;

export const GITHUB_WEBHOOK_EVENTS = [
    "ping",
    "workflow_run",
    "check_run",
    "pull_request",
] as const;

export const ADO_WEBHOOK_EVENTS = [
    "build.complete",
    "git.pullrequest.created",
    "git.pullrequest.updated",
    "git.pullrequest.merged",
] as const;

export const WEBHOOK_NORMALIZED_FILTER_FIELDS = [
    "provider",
    "eventType",
    "action",
    "repository",
    "organization",
    "project",
    "branch",
    "commitSha",
    "pullRequestNumber",
    "pullRequestState",
    "buildStatus",
    "conclusion",
    "actor",
    "workflowName",
] as const;

export type WebhookNormalizedFilterField = typeof WEBHOOK_NORMALIZED_FILTER_FIELDS[number];

export const WEBHOOK_MAX_GENERIC_BYTES = 32 * 1024;
export const WEBHOOK_MAX_PROVIDER_BYTES = 256 * 1024;
export const WEBHOOK_MAX_JSON_DEPTH = 16;
export const WEBHOOK_MAX_JSON_NODES = 8_192;
export const WEBHOOK_MAX_STRING_CHARS = 16_384;
export const WEBHOOK_MAX_BINDINGS_PER_CONNECTOR = 16;
export const WEBHOOK_DEFAULT_ENDPOINT_TTL_SECONDS = 30 * 24 * 3600;
export const WEBHOOK_MAX_ENDPOINT_TTL_SECONDS = 90 * 24 * 3600;
export const WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN = 60;
export const WEBHOOK_MAX_RATE_LIMIT_PER_MIN = 600;
export const WEBHOOK_DEFAULT_GLOBAL_RATE_PER_MIN = 600;
export const WEBHOOK_DEFAULT_SOURCE_IP_RATE_PER_MIN = 120;
export const WEBHOOK_DEFAULT_OUTBOX_MAX_DEPTH = 10_000;
export const WEBHOOK_DEFAULT_MAX_ATTEMPTS = 8;
export const WEBHOOK_DEFAULT_LEASE_SECONDS = 60;
export const WEBHOOK_DEFAULT_ROUTE_TIMEOUT_MS = 30_000;
export const WEBHOOK_DEFAULT_RETENTION_DAYS = 30;
export const WEBHOOK_DEFAULT_SWEEP_BATCH_SIZE = 500;
export const WEBHOOK_CAPABILITY_PREFIX = "pswh_";

export interface WebhookPrincipal {
    provider: string;
    subject: string;
    displayName?: string | null;
    email?: string | null;
}

export interface WebhookViewer {
    principal: WebhookPrincipal;
    isAdmin: boolean;
}

/**
 * Cloud-neutral secret-store interface. Core never stores plaintext secrets in CMS
 * tables — connectors and HMAC-enabled endpoints store only a `secretRef`.
 */
export interface WebhookSecretResolver {
    resolve(ref: string): Promise<string | null> | string | null;
}

export interface WebhookConnectorAuthConfig {
    /** GitHub HMAC-SHA256 secret reference (verified against X-Hub-Signature-256). */
    secretRef?: string;
    /** Azure DevOps Basic auth username reference. */
    usernameRef?: string;
    /** Azure DevOps Basic auth password reference. */
    passwordRef?: string;
}

export interface WebhookConnectorRecord {
    connectorId: string;
    provider: WebhookProvider;
    name: string;
    enabled: boolean;
    authConfig: WebhookConnectorAuthConfig;
    allowedEvents: string[];
    /** Default false (admin-only bindings). Explicit admin opt-in permits non-admin users to bind. */
    allowUserBindings: boolean;
    /** Optional repository allowlist (empty = all repositories reachable by the connector). */
    allowedRepositories: string[];
    rateLimitPerMin: number;
    revision: number;
    createdBy: WebhookPrincipal;
    createdAt: string;
    updatedAt: string;
    revokedAt?: string | null;
}

export interface WebhookSessionTemplateConfig {
    agentName: string;
    namespace: "app" | "package";
    packageName?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort | null;
    contextTier?: ContextTier | null;
    visibility?: SessionVisibility;
    allowedTools?: string[];
    workspace?: SessionWorkspace | null;
    maxConcurrentSessions?: number;
    promptTemplate?: string;
}

export interface WebhookSessionTemplateRecord {
    templateId: string;
    name: string;
    enabled: boolean;
    config: WebhookSessionTemplateConfig;
    revision: number;
    createdBy: WebhookPrincipal;
    createdAt: string;
    updatedAt: string;
    revokedAt?: string | null;
}

export type WebhookBindingActionKind = "create_session" | "raise_signal" | "enqueue_prompt";

export type WebhookBindingFilterValue = string | string[];
export type WebhookBindingFilters = Partial<Record<WebhookNormalizedFilterField, WebhookBindingFilterValue>>;

export type WebhookCoalesceKey = "repository_pull_request";
export type WebhookCoalesceMatchAction = "raise_signal" | "enqueue_prompt" | "noop";

export interface WebhookCoalescingConfig {
    key: WebhookCoalesceKey;
    onMatch: WebhookCoalesceMatchAction;
    signalName?: string;
    wake?: boolean;
    promptTemplate?: string;
}

export interface WebhookBindingActionConfig {
    /** For `create_session`. */
    templateId?: string;
    /** For `raise_signal` and `enqueue_prompt`. */
    targetSessionId?: string;
    /** For `raise_signal`. */
    signalName?: string;
    /** For `raise_signal`. */
    wake?: boolean;
    /** For `create_session` (overrides template default) or `enqueue_prompt`. */
    promptTemplate?: string;
    /** Optional title template for `create_session` (allowlisted variables only). */
    titleTemplate?: string;
}

export interface WebhookBindingRecord {
    bindingId: string;
    connectorId: string;
    name: string;
    enabled: boolean;
    eventTypes: string[];
    filters: WebhookBindingFilters;
    actionKind: WebhookBindingActionKind;
    actionConfig: WebhookBindingActionConfig;
    coalescing?: WebhookCoalescingConfig | null;
    rateLimitPerMin: number;
    owner: WebhookPrincipal;
    createdByAdmin: boolean;
    revision: number;
    createdAt: string;
    updatedAt: string;
    revokedAt?: string | null;
}

export interface SignalEndpointRecord {
    endpointId: string;
    sessionId: string;
    signalName: string;
    label?: string | null;
    hmacSecretRef?: string | null;
    wake: boolean;
    rateLimitPerMin: number;
    maxUses?: number | null;
    useCount: number;
    createdBy: WebhookPrincipal;
    createdAt: string;
    expiresAt?: string | null;
    revokedAt?: string | null;
}

export interface MintedSignalEndpoint extends SignalEndpointRecord {
    /** Raw capability bearer token — returned ONCE at mint time and never stored. */
    token: string;
    /** Full webhook URL when `publicOrigin` is configured, else relative `/hooks/s/<token>`. */
    url: string;
}

export interface WebhookNormalizedEvent {
    provider: WebhookProvider;
    eventType: string;
    deliveryId: string;
    action?: string;
    repository?: string;
    organization?: string;
    project?: string;
    branch?: string;
    commitSha?: string;
    pullRequestNumber?: string;
    pullRequestTitle?: string;
    pullRequestState?: string;
    buildId?: string;
    buildStatus?: string;
    conclusion?: string;
    workflowName?: string;
    actor?: string;
    url?: string;
    occurredAt: string;
}

export type WebhookReceiptStatus =
    | "received"
    | "authenticated"
    | "normalized"
    | "matched"
    | "routed"
    | "queued"
    | "consumed"
    | "dropped"
    | "rejected"
    | "duplicate"
    | "unmatched"
    | "rate_limited"
    | "disabled"
    | "expired"
    | "target_terminal"
    | "routing_failed"
    | "dead_lettered";

export const WEBHOOK_TERMINAL_RECEIPT_STATUSES: ReadonlySet<WebhookReceiptStatus> = new Set([
    "consumed",
    "dropped",
    "rejected",
    "duplicate",
    "unmatched",
    "rate_limited",
    "disabled",
    "expired",
    "target_terminal",
    "dead_lettered",
]);

export interface WebhookReceiptTimelineEntry {
    status: WebhookReceiptStatus;
    at: string;
    detail?: string;
}

export interface WebhookReceiptRecord {
    receiptId: string;
    sourceKind: "signal_endpoint" | "connector";
    provider?: WebhookProvider | null;
    connectorId?: string | null;
    bindingId?: string | null;
    endpointId?: string | null;
    deliveryId?: string | null;
    eventType?: string | null;
    actionKind?: WebhookBindingActionKind | null;
    status: WebhookReceiptStatus;
    httpStatus?: number | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    sessionId?: string | null;
    signalId?: string | null;
    payloadRef?: string | null;
    coalesceKey?: string | null;
    replayOfReceiptId?: string | null;
    replayExpiresAt?: string | null;
    retainUntil?: string | null;
    owner?: WebhookPrincipal | null;
    summary?: Record<string, unknown> | null;
    timeline: WebhookReceiptTimelineEntry[];
    createdAt: string;
    updatedAt: string;
}

export interface WebhookRetentionPolicy {
    terminalReceiptDays: number;
    replayWindowDays: number;
    dedupeRetentionDays: number;
    sweepBatchSize: number;
    revision: number;
    updatedAt: string;
    updatedBy?: WebhookPrincipal | null;
}

export interface WebhookMetricsSummary {
    receiptsByStatus: Record<string, number>;
    outboxPending: number;
    outboxLeased: number;
    deadLetterCount: number;
    oldestDeadLetterAgeSeconds: number | null;
    activeConnectors: number;
    activeBindings: number;
    activeTemplates: number;
    activeEndpoints: number;
    retentionPolicy: WebhookRetentionPolicy;
}

export interface WebhookBindingTestResult {
    bindingId: string;
    matched: boolean;
    reasons: string[];
    normalizedEvent: WebhookNormalizedEvent;
    coalesceKey: string | null;
    renderedPrompt: string | null;
    renderedTitle: string | null;
}

export interface WebhookIngressRequest {
    method: string;
    path: string;
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
    socketRemoteAddress?: string | null;
    socketEncrypted?: boolean;
}

export interface WebhookIngressResponse {
    status: number;
    body: Record<string, unknown>;
}

export interface WebhookIngressConfig {
    enabled: boolean;
    publicOrigin?: string | null;
    allowLoopbackHttp?: boolean;
    trustedProxyIps?: string[];
    secretResolver?: WebhookSecretResolver;
    maxGenericBytes?: number;
    maxProviderBytes?: number;
    globalRatePerMin?: number;
    sourceIpRatePerMin?: number;
    outboxMaxDepth?: number;
    routeTimeoutMs?: number;
    pollIntervalMs?: number;
    retentionSweepIntervalMs?: number;
}
