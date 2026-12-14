/** Wire-only webhook DTOs; no dependency on SDK source or generated dist. */
export interface WebhookPrincipal { provider: string; subject: string }
export type WebhookProvider = "github" | "azure-devops";
export type WebhookResourceState = "active" | "disabled" | "quarantined" | "revoked";
export type WebhookEventField = "provider" | "eventType" | "action" | "repositoryId" | "repository" | "projectId"
    | "pullRequestNumber" | "buildId" | "buildDefinitionId" | "ref" | "status" | "conclusion" | "title" | "url";
export interface WebhookSourceScope { repositoryId: string; projectId?: string; buildDefinitionId?: string }
export interface WebhookEvent extends WebhookSourceScope {
    version: 1; provider: WebhookProvider;
    eventType: "workflow.completed" | "check.completed" | "build.completed" | "pull_request.lifecycle" | "ping";
    action: "completed" | "opened" | "reopened" | "closed" | "synchronize" | "edited" | "ready_for_review"
        | "converted_to_draft" | "created" | "updated" | "merge_attempted" | "ping";
    repository?: string; pullRequestNumber?: number; buildId?: string; ref?: string;
    status?: string; conclusion?: string; title?: string; url?: string;
}
export type WebhookFilter = Partial<Record<WebhookEventField, string | number | Array<string | number>>>;
export interface WebhookPromptTemplate { instruction: string; fields: WebhookEventField[] }
export type WebhookConnectorAuth = { mode: "github-hmac-sha256"; secretRef: string }
    | { mode: "ado-basic"; usernameRef: string; passwordRef: string };
export interface WebhookResource {
    id: string; label: string; owner: WebhookPrincipal; state: WebhookResourceState;
    revision: number; createdAt: string; updatedAt: string;
}
export interface CreateWebhookConnectorInput {
    label: string; provider: WebhookProvider; source: WebhookSourceScope; auth: WebhookConnectorAuth;
    owner?: WebhookPrincipal; rateLimitPerMinute?: number;
}
export interface UpdateWebhookConnectorInput {
    expectedRevision: number; label?: string; state?: Exclude<WebhookResourceState, "revoked">;
    auth?: WebhookConnectorAuth; rateLimitPerMinute?: number;
}
export interface WebhookConnector extends WebhookResource {
    provider: WebhookProvider; source: WebhookSourceScope;
    auth: { mode: WebhookConnectorAuth["mode"]; configured: boolean }; rateLimitPerMinute: number;
}
export interface CreateSignalEndpointOptions {
    label?: string; expiresAt?: string; maxUses?: number; wake?: boolean;
    hmacSecretRef?: string; rateLimitPerMinute?: number;
}
export interface SignalEndpoint {
    endpointId: string; sessionId: string; signalName: string; label: string; owner: WebhookPrincipal;
    wake: boolean; hmacConfigured: boolean; expiresAt: string; maxUses: number | null; useCount: number;
    revokedAt: string | null; createdAt: string; rateLimitPerMinute: number;
}
export interface CreatedSignalEndpoint extends SignalEndpoint { token: string; url: string }
export type WebhookCoalescingAction = { type: "noop" } | { type: "raise_signal"; signalName: string; wake?: boolean }
    | { type: "enqueue_prompt"; prompt: WebhookPromptTemplate };
export interface WebhookCoalescing { key: "repository_pull_request"; onMatch: WebhookCoalescingAction }
export type WebhookBindingAction = { type: "create_session"; templateId: string; coalescing?: WebhookCoalescing }
    | { type: "raise_signal"; sessionId: string; signalName: string; wake?: boolean }
    | { type: "enqueue_prompt"; sessionId: string; prompt: WebhookPromptTemplate };
export interface CreateWebhookBindingInput {
    label: string; connectorId: string; filters: WebhookFilter; action: WebhookBindingAction; rateLimitPerMinute?: number;
}
export interface UpdateWebhookBindingInput {
    expectedRevision: number; label?: string; state?: Exclude<WebhookResourceState, "revoked">;
    filters?: WebhookFilter; action?: WebhookBindingAction; rateLimitPerMinute?: number;
}
export interface WebhookBinding extends WebhookResource {
    connectorId: string; filters: WebhookFilter; action: WebhookBindingAction; rateLimitPerMinute: number;
}
export interface WebhookSessionTemplateConfig {
    agentName?: string; namespace: string; model?: string;
    reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
    contextTier?: "default" | "long_context"; visibility?: "private" | "shared_read" | "shared_write";
}
export interface CreateWebhookSessionTemplateInput {
    label: string; owner?: WebhookPrincipal; source: WebhookSourceScope;
    config: WebhookSessionTemplateConfig; prompt: WebhookPromptTemplate;
}
export interface UpdateWebhookSessionTemplateInput {
    expectedRevision: number; label?: string; state?: Exclude<WebhookResourceState, "revoked">;
    config?: WebhookSessionTemplateConfig; prompt?: WebhookPromptTemplate;
}
export interface WebhookSessionTemplate extends WebhookResource {
    source: WebhookSourceScope; config: WebhookSessionTemplateConfig; prompt: WebhookPromptTemplate;
    approvedBy: WebhookPrincipal;
}
export type WebhookReceiptStatus = "received" | "authenticated" | "normalized" | "matched" | "routed" | "queued" | "consumed"
    | "rejected" | "duplicate" | "unmatched" | "rate_limited" | "disabled" | "expired" | "target_terminal"
    | "routing_failed" | "dead_lettered" | "dropped";
export interface WebhookReceipt {
    receiptId: string; connectorId?: string; endpointId?: string; bindingId?: string; deliveryId: string;
    status: WebhookReceiptStatus; eventType?: string; action?: string; sessionId?: string; signalId?: string;
    attempts: number; duplicateCount: number; replayCount: number; lastErrorCode?: string;
    receivedAt: string; updatedAt: string; nextAttemptAt?: string; settledAt?: string;
    receiptExpiresAt?: string; replayExpiresAt?: string; payloadRetained: boolean; replayAvailable: boolean;
    timeline: Array<{ status: WebhookReceiptStatus; at: string; code?: string }>;
}
export interface WebhookReceiptQuery {
    connectorId?: string; endpointId?: string; sessionId?: string; status?: WebhookReceiptStatus; limit?: number; before?: string;
}
export interface WebhookRetentionPolicy {
    revision: number; receiptRetentionDays: number; replayRetentionDays: number; updatedAt: string;
}
export interface UpdateWebhookRetentionPolicyInput { expectedRevision: number; receiptRetentionDays: number; replayRetentionDays: number }
export interface WebhookMetrics {
    receipts: Array<{ provider: WebhookProvider | "generic"; status: WebhookReceiptStatus; count: number }>;
    pending: number; deadLettered: number; oldestPendingAgeSeconds: number; oldestDeadLetterAgeSeconds: number;
    retention: { policy: WebhookRetentionPolicy; lastSweepAt: string | null; nextSweepAt: string | null;
        receiptsDeleted: number; payloadsDeleted: number };
}
export interface WebhookBindingTest {
    matches: boolean; authorized: boolean; authorizationScope: "persisted_policy";
    action: WebhookBindingAction["type"]; event: WebhookEvent;
}
