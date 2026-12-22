/**
 * PostgreSQL CMS store for PilotSwarm durable signal endpoints, webhook connectors,
 * trusted bindings, approved session templates, atomic coalescing, receipts,
 * outbox leasing, sliding-window rate limits, retention policy, and audit log.
 *
 * @module
 */
import crypto from "node:crypto";
import type pg from "pg";
import { evaluateRoleObservation } from "../api/src/session-authz.js";
import { sessionIdentityFromRow, signalTargetRefusal } from "./identity-sessions.js";
import {
    ADO_WEBHOOK_EVENTS,
    GITHUB_WEBHOOK_EVENTS,
    WEBHOOK_DEFAULT_MAX_ATTEMPTS,
    WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN,
    WEBHOOK_DEFAULT_RETENTION_DAYS,
    WEBHOOK_MAX_BINDINGS_PER_CONNECTOR,
    type MintedSignalEndpoint,
    type SignalEndpointRecord,
    type WebhookBindingActionConfig,
    type WebhookBindingActionKind,
    type WebhookBindingFilters,
    type WebhookBindingRecord,
    type WebhookCoalescingConfig,
    type WebhookConnectorAuthConfig,
    type WebhookConnectorRecord,
    type WebhookMetricsSummary,
    type WebhookPrincipal,
    type WebhookProvider,
    type WebhookReceiptRecord,
    type WebhookReceiptStatus,
    type WebhookRetentionPolicy,
    type WebhookSessionTemplateConfig,
    type WebhookSessionTemplateRecord,
    type WebhookViewer,
} from "./webhook-types.js";
import {
    createWebhookError,
    mintCapabilityToken,
    validateEndpointTtlSeconds,
    validateMaxUses,
    validateRateLimit,
    validateSecretRef,
    validateSignalName,
    validateWebhookFilters,
} from "./webhook-validation.js";

const GITHUB_EVENTS = new Set<string>(GITHUB_WEBHOOK_EVENTS);
const ADO_EVENTS = new Set<string>(ADO_WEBHOOK_EVENTS);

function quoteSchema(schema: string): string {
    return `"${schema.replace(/"/g, "\"\"")}"`;
}

function samePrincipal(a: WebhookPrincipal | null | undefined, b: WebhookPrincipal | null | undefined): boolean {
    if (!a || !b) return false;
    return a.provider === b.provider && a.subject === b.subject;
}

function requireAdmin(viewer: WebhookViewer, action: string): void {
    if (!viewer.isAdmin) {
        throw createWebhookError("FORBIDDEN", 403, `Administrator role is required to ${action}.`);
    }
}

function requireOwnerOrAdmin(viewer: WebhookViewer, owner: WebhookPrincipal | null | undefined, action: string): void {
    if (viewer.isAdmin) return;
    if (samePrincipal(viewer.principal, owner)) return;
    throw createWebhookError("FORBIDDEN", 403, `Owner or administrator role is required to ${action}.`);
}

function toIso(v: unknown): string {
    if (v instanceof Date) return v.toISOString();
    if (typeof v === "string") return v;
    return new Date().toISOString();
}

function toIsoOrNull(v: unknown): string | null {
    if (v == null) return null;
    return toIso(v);
}

function mapEndpoint(row: any): SignalEndpointRecord {
    return {
        endpointId: row.endpoint_id,
        sessionId: row.session_id,
        signalName: row.signal_name,
        label: row.label ?? null,
        hmacSecretRef: row.hmac_secret_ref ?? null,
        wake: row.wake === true,
        rateLimitPerMin: Number(row.rate_limit_per_min) || WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN,
        maxUses: row.max_uses != null ? Number(row.max_uses) : null,
        useCount: Number(row.use_count) || 0,
        createdBy: row.created_by,
        createdAt: toIso(row.created_at),
        expiresAt: toIsoOrNull(row.expires_at),
        revokedAt: toIsoOrNull(row.revoked_at),
    };
}

function mapConnector(row: any): WebhookConnectorRecord {
    return {
        connectorId: row.connector_id,
        provider: row.provider,
        name: row.name,
        enabled: row.enabled === true,
        authConfig: row.auth_config ?? {},
        allowedEvents: Array.isArray(row.allowed_events) ? row.allowed_events : [],
        allowUserBindings: row.allow_user_bindings === true,
        allowedRepositories: Array.isArray(row.allowed_repositories) ? row.allowed_repositories : [],
        rateLimitPerMin: Number(row.rate_limit_per_min) || 120,
        revision: Number(row.revision) || 1,
        createdBy: row.created_by,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
        revokedAt: toIsoOrNull(row.revoked_at),
    };
}

function mapTemplate(row: any): WebhookSessionTemplateRecord {
    return {
        templateId: row.template_id,
        name: row.name,
        enabled: row.enabled === true,
        config: row.config ?? {},
        revision: Number(row.revision) || 1,
        createdBy: row.created_by,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
        revokedAt: toIsoOrNull(row.revoked_at),
    };
}

function mapBinding(row: any): WebhookBindingRecord {
    return {
        bindingId: row.binding_id,
        connectorId: row.connector_id,
        name: row.name,
        enabled: row.enabled === true,
        eventTypes: Array.isArray(row.event_types) ? row.event_types : [],
        filters: row.filters ?? {},
        actionKind: row.action_kind,
        actionConfig: row.action_config ?? {},
        coalescing: row.coalescing_config ?? null,
        rateLimitPerMin: Number(row.rate_limit_per_min) || WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN,
        owner: {
            provider: row.owner_provider,
            subject: row.owner_subject,
            ...(row.owner_display ? { displayName: row.owner_display } : {}),
            ...(row.owner_email ? { email: row.owner_email } : {}),
        },
        createdByAdmin: row.created_by_admin === true,
        revision: Number(row.revision) || 1,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
        revokedAt: toIsoOrNull(row.revoked_at),
    };
}

function mapReceipt(row: any): WebhookReceiptRecord {
    return {
        receiptId: row.receipt_id,
        sourceKind: row.source_kind,
        provider: row.provider ?? null,
        connectorId: row.connector_id ?? null,
        bindingId: row.binding_id ?? null,
        endpointId: row.endpoint_id ?? null,
        deliveryId: row.delivery_id ?? null,
        eventType: row.event_type ?? null,
        actionKind: row.action_kind ?? null,
        status: row.status,
        httpStatus: row.http_status != null ? Number(row.http_status) : null,
        errorCode: row.error_code ?? null,
        errorMessage: row.error_message ?? null,
        sessionId: row.session_id ?? null,
        signalId: row.signal_id ?? null,
        payloadRef: row.payload_ref ?? null,
        coalesceKey: row.coalesce_key ?? null,
        replayOfReceiptId: row.replay_of_receipt_id ?? null,
        replayExpiresAt: toIsoOrNull(row.replay_expires_at),
        retainUntil: toIsoOrNull(row.retain_until),
        owner: row.owner ?? null,
        summary: row.summary ?? null,
        timeline: Array.isArray(row.timeline) ? row.timeline : [],
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
    };
}

function mapRetentionPolicy(row: any): WebhookRetentionPolicy {
    return {
        terminalReceiptDays: Number(row?.terminal_receipt_days) || WEBHOOK_DEFAULT_RETENTION_DAYS,
        replayWindowDays: Number(row?.replay_window_days) || WEBHOOK_DEFAULT_RETENTION_DAYS,
        dedupeRetentionDays: Number(row?.dedupe_retention_days) || 90,
        sweepBatchSize: Number(row?.sweep_batch_size) || 500,
        revision: Number(row?.revision) || 1,
        updatedAt: toIso(row?.updated_at),
        updatedBy: row?.updated_by ?? null,
    };
}

function validateProviderEvents(provider: WebhookProvider, events: unknown): string[] {
    const allowed = provider === "github" ? GITHUB_EVENTS : ADO_EVENTS;
    if (!Array.isArray(events) || events.length === 0) {
        return [...allowed];
    }
    const clean: string[] = [];
    for (const ev of events) {
        if (typeof ev !== "string" || !allowed.has(ev)) {
            throw createWebhookError(
                "WEBHOOK_INVALID_CONFIG",
                400,
                `Event '${String(ev)}' is not supported for provider '${provider}'. Allowed: ${[...allowed].join(", ")}.`,
            );
        }
        if (!clean.includes(ev)) clean.push(ev);
    }
    return clean;
}

function validateConnectorAuthConfig(provider: WebhookProvider, auth: unknown): WebhookConnectorAuthConfig {
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "authConfig is required.");
    }
    const obj = auth as Record<string, unknown>;
    if (provider === "github") {
        return { secretRef: validateSecretRef(obj.secretRef, "authConfig.secretRef") };
    }
    return {
        usernameRef: validateSecretRef(obj.usernameRef, "authConfig.usernameRef"),
        passwordRef: validateSecretRef(obj.passwordRef, "authConfig.passwordRef"),
    };
}

function validateTemplateConfig(raw: unknown): WebhookSessionTemplateConfig {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "template config is required.");
    }
    const obj = raw as Record<string, unknown>;
    const agentName = typeof obj.agentName === "string" ? obj.agentName.trim() : "";
    if (!agentName || agentName.length > 128) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "template config.agentName is required.");
    }
    const namespace = obj.namespace === "package" ? "package" : "app";
    const packageName = typeof obj.packageName === "string" && obj.packageName.trim()
        ? obj.packageName.trim().slice(0, 128)
        : undefined;
    if (namespace === "package" && !packageName) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "template config.packageName is required when namespace is 'package'.");
    }
    const maxConcurrentSessions = obj.maxConcurrentSessions !== undefined && obj.maxConcurrentSessions !== null
        ? Number(obj.maxConcurrentSessions)
        : undefined;
    if (maxConcurrentSessions !== undefined && (!Number.isInteger(maxConcurrentSessions) || maxConcurrentSessions < 1 || maxConcurrentSessions > 100)) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "template config.maxConcurrentSessions must be an integer between 1 and 100.");
    }
    const allowedTools = Array.isArray(obj.allowedTools)
        ? obj.allowedTools.filter((t): t is string => typeof t === "string" && Boolean(t.trim())).map((t) => t.trim())
        : undefined;
    return {
        agentName,
        namespace,
        ...(packageName ? { packageName } : {}),
        ...(typeof obj.model === "string" && obj.model.trim() ? { model: obj.model.trim() } : {}),
        ...(obj.reasoningEffort !== undefined ? { reasoningEffort: obj.reasoningEffort as any } : {}),
        ...(obj.contextTier !== undefined ? { contextTier: obj.contextTier as any } : {}),
        ...(obj.visibility === "private" || obj.visibility === "shared_read" || obj.visibility === "shared_write"
            ? { visibility: obj.visibility }
            : {}),
        ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
        ...(obj.workspace !== undefined ? { workspace: obj.workspace as any } : {}),
        ...(maxConcurrentSessions !== undefined ? { maxConcurrentSessions } : {}),
        ...(typeof obj.promptTemplate === "string" && obj.promptTemplate.trim()
            ? { promptTemplate: obj.promptTemplate.trim().slice(0, 4_000) }
            : {}),
    };
}

function validateCoalescingConfig(raw: unknown): WebhookCoalescingConfig | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "coalescing must be an object.");
    }
    const obj = raw as Record<string, unknown>;
    if (obj.key !== "repository_pull_request") {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "coalescing.key must be 'repository_pull_request'.");
    }
    if (obj.onMatch !== "raise_signal" && obj.onMatch !== "enqueue_prompt" && obj.onMatch !== "noop") {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "coalescing.onMatch must be 'raise_signal', 'enqueue_prompt', or 'noop'.");
    }
    const signalName = obj.onMatch === "raise_signal" ? validateSignalName(obj.signalName) : undefined;
    const promptTemplate = typeof obj.promptTemplate === "string" && obj.promptTemplate.trim()
        ? obj.promptTemplate.trim().slice(0, 4_000)
        : undefined;
    return {
        key: "repository_pull_request",
        onMatch: obj.onMatch,
        ...(signalName ? { signalName } : {}),
        ...(obj.wake === true ? { wake: true } : {}),
        ...(promptTemplate ? { promptTemplate } : {}),
    };
}

function validateActionConfig(kind: WebhookBindingActionKind, raw: unknown): WebhookBindingActionConfig {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "actionConfig is required.");
    }
    const obj = raw as Record<string, unknown>;
    if (kind === "create_session") {
        const templateId = typeof obj.templateId === "string" ? obj.templateId.trim() : "";
        if (!templateId) {
            throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "create_session binding requires actionConfig.templateId.");
        }
        return {
            templateId,
            ...(typeof obj.promptTemplate === "string" && obj.promptTemplate.trim()
                ? { promptTemplate: obj.promptTemplate.trim().slice(0, 4_000) }
                : {}),
            ...(typeof obj.titleTemplate === "string" && obj.titleTemplate.trim()
                ? { titleTemplate: obj.titleTemplate.trim().slice(0, 200) }
                : {}),
        };
    }
    const targetSessionId = typeof obj.targetSessionId === "string" ? obj.targetSessionId.trim() : "";
    if (!targetSessionId) {
        throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, `${kind} binding requires actionConfig.targetSessionId.`);
    }
    if (kind === "raise_signal") {
        return {
            targetSessionId,
            signalName: validateSignalName(obj.signalName),
            wake: obj.wake === true,
        };
    }
    return {
        targetSessionId,
        ...(typeof obj.promptTemplate === "string" && obj.promptTemplate.trim()
            ? { promptTemplate: obj.promptTemplate.trim().slice(0, 4_000) }
            : {}),
    };
}

export interface ClaimedOutboxItem {
    outboxId: number;
    receiptId: string;
    attempts: number;
    maxAttempts: number;
    payloadJson: Record<string, unknown> | null;
}

export interface CoalescingClaimResult {
    outcome: "creator" | "creator_done" | "ready" | "wait_creator" | "takeover_creator";
    sessionId: string;
    creatorReceiptId: string;
}

export class WebhookStore {
    private readonly s: string;

    constructor(
        private readonly pool: pg.Pool,
        schema: string,
    ) {
        this.s = quoteSchema(schema);
    }

    private async audit(
        action: string,
        resourceKind: string,
        resourceId: string,
        actor: WebhookPrincipal | null | undefined,
        detail?: Record<string, unknown>,
    ): Promise<void> {
        await this.pool.query(
            `SELECT ${this.s}.cms_webhook_audit($1, $2, $3, $4::jsonb, $5::jsonb)`,
            [action, resourceKind, resourceId, actor ? JSON.stringify(actor) : null, detail ? JSON.stringify(detail) : null],
        );
    }

    async hasSessionWriteAccess(sessionId: string, principal: WebhookPrincipal): Promise<boolean> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_check_session_write_access($1, $2, $3) AS allowed`,
            [sessionId, principal.provider, principal.subject],
        );
        return res.rows[0]?.allowed === true;
    }

    async isBindingAdminAuthorityActive(principal: WebhookPrincipal): Promise<boolean> {
        // Direct SDK and auth-disabled (PORTAL_AUTH_PROVIDER=none) deployments use synthetic
        // principals that never receive interactive portal sign-in rows in `users`.
        if ((principal.provider === "local" && principal.subject === "default")
            || (principal.provider === "none" && principal.subject === "unknown")) {
            return true;
        }
        const res = await this.pool.query(
            `SELECT role, role_seen_at FROM ${this.s}.cms_get_user_role($1, $2)`,
            [principal.provider, principal.subject],
        );
        const row = res.rows[0];
        // No interactive sign-in role recorded (e.g. direct SDK / MCP admin with custom principal):
        // retain creation-time admin authority unless an explicit demotion is observed.
        if (!row || !row.role) return true;
        // Unattended webhooks must survive overnight/weekend portal inactivity (>12h), so pass
        // maxAgeMs: Infinity while still enforcing explicit demotion ('user') and the
        // anonymous-principal guard via canonical evaluateRoleObservation.
        const seenAt = row.role_seen_at instanceof Date
            ? row.role_seen_at
            : (row.role_seen_at ? new Date(row.role_seen_at) : new Date(0));
        return evaluateRoleObservation(
            { role: row.role, seenAt },
            {
                principal: { provider: principal.provider, subject: principal.subject },
                maxAgeMs: Number.POSITIVE_INFINITY,
            },
        ).isAdmin;
    }

    /**
     * Signals, signal endpoints and webhook bindings never target an owner-bound (Run-as-me) session, or one whose stored
     * identity cannot be read (IDENTITY_SESSION_DENIED, 403; identity-sessions.ts signalTargetRefusal). A session with no
     * row is left to the caller's not-found answer.
     */
    async assertSignalTarget(sessionId: string, action: string): Promise<void> {
        let row: any;
        try {
            const res = await this.pool.query(
                `SELECT session_id, identity_mode, identity_provider, identity_subject, root_session_id, incarnation, identity, identity_binding
                   FROM ${this.s}.sessions WHERE session_id = $1 AND deleted_at IS NULL`,
                [sessionId],
            );
            row = res.rows[0];
            if (!row) return;
        } catch {
            row = null;
        }
        const refusal = signalTargetRefusal(row ? sessionIdentityFromRow(row) : null, sessionId, action);
        if (refusal) throw refusal;
    }

    private async assertTargetSessionWritable(
        viewer: WebhookViewer,
        targetSessionId: string,
    ): Promise<void> {
        const target = await this.getTargetSessionState(targetSessionId);
        if (!target.exists || target.deleted) {
            throw createWebhookError("NOT_FOUND", 404, `Target session '${targetSessionId.slice(0, 8)}' was not found.`);
        }
        if (target.isSystem) {
            throw createWebhookError("FORBIDDEN", 403, "Webhook bindings cannot target system sessions.");
        }
        if (target.sessionKind === "workflow") {
            throw createWebhookError("INVALID_SIGNAL", 409, "Webhook bindings cannot target Workflow sessions.");
        }
        if (target.state && ["failed", "cancelled", "completed"].includes(target.state)) {
            throw createWebhookError("SESSION_TERMINAL", 410, `Target session '${targetSessionId.slice(0, 8)}' is terminal (${target.state}).`);
        }
        if (!viewer.isAdmin) {
            const allowed = await this.hasSessionWriteAccess(targetSessionId, viewer.principal);
            if (!allowed) {
                throw createWebhookError("FORBIDDEN", 403, `Write access to target session '${targetSessionId.slice(0, 8)}' is required.`);
            }
        }
        await this.assertSignalTarget(targetSessionId, "Webhook binding");
    }

    // ─── Signal Capability Endpoints ────────────────────────────

    async createSignalEndpoint(
        viewer: WebhookViewer,
        input: {
            sessionId: string;
            signalName: string;
            label?: string;
            hmacSecretRef?: string;
            wake?: boolean;
            expiresInSeconds?: number;
            maxUses?: number;
            rateLimitPerMin?: number;
            publicOrigin?: string | null;
        },
    ): Promise<MintedSignalEndpoint> {
        const signalName = validateSignalName(input.signalName);
        const ttlSec = validateEndpointTtlSeconds(input.expiresInSeconds);
        const maxUses = validateMaxUses(input.maxUses);
        const rateLimit = validateRateLimit(input.rateLimitPerMin);
        let hmacSecretRef: string | null = null;
        if (input.hmacSecretRef !== undefined && input.hmacSecretRef !== null && input.hmacSecretRef !== "") {
            requireAdmin(viewer, "configure hmacSecretRef on a signal endpoint");
            hmacSecretRef = validateSecretRef(input.hmacSecretRef, "hmacSecretRef");
        }
        const label = typeof input.label === "string" && input.label.trim()
            ? input.label.replace(/[\r\n\0]/g, " ").trim().slice(0, 160)
            : null;

        // Verify target session exists and is live (not deleted, not terminal, not system).
        const sess = await this.getTargetSessionState(input.sessionId);
        if (!sess.exists || sess.deleted) {
            throw createWebhookError("NOT_FOUND", 404, `Session ${input.sessionId.slice(0, 8)} was not found.`);
        }
        if (sess.isSystem) {
            throw createWebhookError("FORBIDDEN", 403, "Signal webhook endpoints cannot target system sessions.");
        }
        if (sess.sessionKind === "workflow") {
            throw createWebhookError("INVALID_SIGNAL", 409, "Signal webhook endpoints cannot target Workflow sessions.");
        }
        if (sess.state && ["failed", "cancelled", "completed"].includes(sess.state)) {
            throw createWebhookError("SESSION_TERMINAL", 410, `Session ${input.sessionId.slice(0, 8)} is terminal (${sess.state}).`);
        }
        await this.assertSignalTarget(input.sessionId, "Signal endpoint");

        const endpointId = `sgep_${crypto.randomBytes(8).toString("hex")}`;
        const { token, tokenHash } = mintCapabilityToken();
        const expiresAt = new Date(Date.now() + ttlSec * 1000);

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_create_signal_endpoint($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
            [
                endpointId,
                tokenHash,
                input.sessionId,
                signalName,
                label,
                hmacSecretRef,
                input.wake === true,
                rateLimit,
                maxUses,
                JSON.stringify(viewer.principal),
                expiresAt,
            ],
        );
        await this.audit("create", "signal_endpoint", endpointId, viewer.principal, {
            sessionId: input.sessionId,
            signalName,
            wake: input.wake === true,
            maxUses,
        });

        const base = input.publicOrigin ? input.publicOrigin.replace(/\/+$/, "") : "";
        return {
            ...mapEndpoint(res.rows[0]),
            token,
            url: `${base}/hooks/s/${token}`,
        };
    }

    async listSignalEndpoints(sessionId: string): Promise<SignalEndpointRecord[]> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_list_signal_endpoints($1)`,
            [sessionId],
        );
        return res.rows.map(mapEndpoint);
    }

    async getSignalEndpointById(endpointId: string): Promise<SignalEndpointRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_signal_endpoint($1)`,
            [endpointId],
        );
        return res.rows[0] ? mapEndpoint(res.rows[0]) : null;
    }

    async revokeSignalEndpoint(viewer: WebhookViewer, endpointId: string): Promise<SignalEndpointRecord> {
        const record = await this.getSignalEndpointById(endpointId);
        if (!record) {
            throw createWebhookError("NOT_FOUND", 404, `Signal endpoint '${endpointId}' was not found.`);
        }
        // Allow endpoint creator, OR the target session's owner, OR an unrestricted admin.
        let isSessionOwner = false;
        if (!viewer.isAdmin && !samePrincipal(viewer.principal, record.createdBy)) {
            const target = await this.getTargetSessionState(record.sessionId);
            if (target.ownerProvider === viewer.principal.provider && target.ownerSubject === viewer.principal.subject) {
                isSessionOwner = true;
            }
        }
        if (!isSessionOwner) {
            requireOwnerOrAdmin(viewer, record.createdBy, "revoke this signal endpoint");
        }

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_revoke_signal_endpoint($1)`,
            [endpointId],
        );
        await this.audit("revoke", "signal_endpoint", endpointId, viewer.principal, {
            sessionId: record.sessionId,
        });
        return mapEndpoint(res.rows[0]);
    }

    async lookupSignalEndpoint(tokenHash: string): Promise<{
        exhausted: boolean;
        endpointId: string;
        sessionId: string;
        signalName: string;
        label: string | null;
        hmacSecretRef: string | null;
        wake: boolean;
        rateLimitPerMin: number;
        createdBy: WebhookPrincipal;
    } | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_lookup_signal_endpoint($1, now())`,
            [tokenHash],
        );
        const row = res.rows[0];
        if (!row || !row.found) return null;
        return {
            exhausted: row.exhausted === true,
            endpointId: row.endpoint_id,
            sessionId: row.session_id,
            signalName: row.signal_name,
            label: row.label ?? null,
            hmacSecretRef: row.hmac_secret_ref ?? null,
            wake: row.wake === true,
            rateLimitPerMin: Number(row.rate_limit_per_min) || WEBHOOK_DEFAULT_RATE_LIMIT_PER_MIN,
            createdBy: row.created_by,
        };
    }

    async findDelivery(scopeKey: string, deliveryKey: string): Promise<string | null> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_find_delivery($1, $2) AS first_receipt_id`,
            [scopeKey, deliveryKey],
        );
        return res.rows[0]?.first_receipt_id ?? null;
    }

    async incrementEndpointUse(endpointId: string): Promise<boolean> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_increment_endpoint_use($1, now()) AS ok`,
            [endpointId],
        );
        return res.rows[0]?.ok === true;
    }

    async getTargetSessionState(sessionId: string): Promise<{
        exists: boolean;
        deleted: boolean;
        isSystem: boolean;
        sessionKind: string | null;
        state: string | null;
        visibility: string | null;
        ownerProvider: string | null;
        ownerSubject: string | null;
    }> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_session_target($1)`,
            [sessionId],
        );
        const row = res.rows[0];
        if (!row || !row.exists_row) {
            return {
                exists: false,
                deleted: false,
                isSystem: false,
                sessionKind: null,
                state: null,
                visibility: null,
                ownerProvider: null,
                ownerSubject: null,
            };
        }
        return {
            exists: true,
            deleted: row.deleted === true,
            isSystem: row.is_system === true,
            sessionKind: row.session_kind ?? null,
            state: row.state ?? null,
            visibility: row.visibility ?? null,
            ownerProvider: row.owner_provider ?? null,
            ownerSubject: row.owner_subject ?? null,
        };
    }

    // ─── Connectors (Admin-Owned) ───────────────────────────────

    async createConnector(
        viewer: WebhookViewer,
        input: {
            provider: WebhookProvider;
            name: string;
            enabled?: boolean;
            authConfig: WebhookConnectorAuthConfig;
            allowedEvents?: string[];
            allowUserBindings?: boolean;
            allowedRepositories?: string[];
            rateLimitPerMin?: number;
        },
    ): Promise<WebhookConnectorRecord> {
        requireAdmin(viewer, "create a webhook connector");
        if (input.provider !== "github" && input.provider !== "ado") {
            throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "provider must be 'github' or 'ado'.");
        }
        const name = typeof input.name === "string" ? input.name.trim().slice(0, 128) : "";
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "connector name is required.");
        const authConfig = validateConnectorAuthConfig(input.provider, input.authConfig);
        const allowedEvents = validateProviderEvents(input.provider, input.allowedEvents);
        const allowUserBindings = input.allowUserBindings !== false;
        const allowedRepositories = Array.isArray(input.allowedRepositories)
            ? [...new Set(input.allowedRepositories.filter((r): r is string => typeof r === "string" && Boolean(r.trim())).map((r) => r.trim().slice(0, 256)))]
            : [];
        const rateLimit = validateRateLimit(input.rateLimitPerMin, 120);
        const connectorId = `whc_${crypto.randomUUID()}`;

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_create_connector($1, $2, $3, $4, $5::jsonb, $6::text[], $7, $8::text[], $9, $10::jsonb)`,
            [
                connectorId,
                input.provider,
                name,
                input.enabled !== false,
                JSON.stringify(authConfig),
                allowedEvents,
                allowUserBindings,
                allowedRepositories,
                rateLimit,
                JSON.stringify(viewer.principal),
            ],
        );
        await this.audit("create", "connector", connectorId, viewer.principal, {
            provider: input.provider,
            name,
            allowUserBindings,
            allowedRepositories,
        });
        return mapConnector(res.rows[0]);
    }

    async listConnectors(viewer: WebhookViewer): Promise<WebhookConnectorRecord[]> {
        // Non-admins only see connectors explicitly opted into user bindings.
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_list_connectors($1)`,
            [viewer.isAdmin === true],
        );
        return res.rows.map(mapConnector);
    }

    async getConnectorById(connectorId: string): Promise<WebhookConnectorRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_connector($1)`,
            [connectorId],
        );
        return res.rows[0] ? mapConnector(res.rows[0]) : null;
    }

    async updateConnector(
        viewer: WebhookViewer,
        connectorId: string,
        patch: {
            name?: string;
            enabled?: boolean;
            authConfig?: WebhookConnectorAuthConfig;
            allowedEvents?: string[];
            allowUserBindings?: boolean;
            allowedRepositories?: string[];
            rateLimitPerMin?: number;
            expectedRevision?: number;
        },
    ): Promise<WebhookConnectorRecord> {
        requireAdmin(viewer, "update a webhook connector");
        const existing = await this.getConnectorById(connectorId);
        if (!existing || existing.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${connectorId}' was not found.`);
        }
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== existing.revision) {
            throw createWebhookError("CONFLICT", 409, `Connector revision mismatch (expected ${patch.expectedRevision}, current ${existing.revision}).`);
        }
        const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 128) : existing.name;
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "connector name must not be empty.");
        const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
        const authConfig = patch.authConfig !== undefined
            ? validateConnectorAuthConfig(existing.provider, patch.authConfig)
            : existing.authConfig;
        const allowedEvents = patch.allowedEvents !== undefined
            ? validateProviderEvents(existing.provider, patch.allowedEvents)
            : existing.allowedEvents;
        const allowUserBindings = patch.allowUserBindings !== undefined
            ? patch.allowUserBindings === true
            : existing.allowUserBindings;
        const allowedRepositories = patch.allowedRepositories !== undefined
            ? [...new Set(patch.allowedRepositories.filter((r): r is string => typeof r === "string" && Boolean(r.trim())).map((r) => r.trim().slice(0, 256)))]
            : existing.allowedRepositories;
        const rateLimit = patch.rateLimitPerMin !== undefined
            ? validateRateLimit(patch.rateLimitPerMin, existing.rateLimitPerMin)
            : existing.rateLimitPerMin;

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_update_connector($1, $2, $3, $4::jsonb, $5::text[], $6, $7::text[], $8, $9)`,
            [connectorId, name, enabled, JSON.stringify(authConfig), allowedEvents, allowUserBindings, allowedRepositories, rateLimit, existing.revision],
        );
        if (!res.rows[0]) {
            throw createWebhookError("CONFLICT", 409, "Connector was modified concurrently.");
        }
        await this.audit("update", "connector", connectorId, viewer.principal, {
            enabled,
            secretRotated: patch.authConfig !== undefined,
        });
        return mapConnector(res.rows[0]);
    }

    async revokeConnector(viewer: WebhookViewer, connectorId: string): Promise<WebhookConnectorRecord> {
        requireAdmin(viewer, "revoke a webhook connector");
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_revoke_connector($1)`,
            [connectorId],
        );
        if (!res.rows[0]) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${connectorId}' was not found.`);
        }
        await this.audit("revoke", "connector", connectorId, viewer.principal);
        return mapConnector(res.rows[0]);
    }

    // ─── Approved Session Templates (Admin-Owned) ───────────────

    async createTemplate(
        viewer: WebhookViewer,
        input: { name: string; enabled?: boolean; config: WebhookSessionTemplateConfig },
    ): Promise<WebhookSessionTemplateRecord> {
        requireAdmin(viewer, "create a webhook session template");
        const name = typeof input.name === "string" ? input.name.trim().slice(0, 128) : "";
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "template name is required.");
        const config = validateTemplateConfig(input.config);
        const templateId = `wht_${crypto.randomUUID()}`;

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_create_template($1, $2, $3, $4::jsonb, $5::jsonb)`,
            [templateId, name, input.enabled !== false, JSON.stringify(config), JSON.stringify(viewer.principal)],
        );
        await this.audit("create", "template", templateId, viewer.principal, { name, agentName: config.agentName });
        return mapTemplate(res.rows[0]);
    }

    async listTemplates(viewer: WebhookViewer): Promise<WebhookSessionTemplateRecord[]> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_list_templates($1)`,
            [viewer.isAdmin === true],
        );
        return res.rows.map(mapTemplate);
    }

    async getTemplateById(templateId: string): Promise<WebhookSessionTemplateRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_template($1)`,
            [templateId],
        );
        return res.rows[0] ? mapTemplate(res.rows[0]) : null;
    }

    async updateTemplate(
        viewer: WebhookViewer,
        templateId: string,
        patch: { name?: string; enabled?: boolean; config?: WebhookSessionTemplateConfig; expectedRevision?: number },
    ): Promise<WebhookSessionTemplateRecord> {
        requireAdmin(viewer, "update a webhook session template");
        const existing = await this.getTemplateById(templateId);
        if (!existing || existing.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Template '${templateId}' was not found.`);
        }
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== existing.revision) {
            throw createWebhookError("CONFLICT", 409, `Template revision mismatch.`);
        }
        const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 128) : existing.name;
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "template name must not be empty.");
        const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
        const config = patch.config !== undefined ? validateTemplateConfig(patch.config) : existing.config;

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_update_template($1, $2, $3, $4::jsonb, $5)`,
            [templateId, name, enabled, JSON.stringify(config), existing.revision],
        );
        if (!res.rows[0]) throw createWebhookError("CONFLICT", 409, "Template was modified concurrently.");
        await this.audit("update", "template", templateId, viewer.principal, { enabled });
        return mapTemplate(res.rows[0]);
    }

    async revokeTemplate(viewer: WebhookViewer, templateId: string): Promise<WebhookSessionTemplateRecord> {
        requireAdmin(viewer, "revoke a webhook session template");
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_revoke_template($1)`,
            [templateId],
        );
        if (!res.rows[0]) throw createWebhookError("NOT_FOUND", 404, `Template '${templateId}' was not found.`);
        await this.audit("revoke", "template", templateId, viewer.principal);
        return mapTemplate(res.rows[0]);
    }

    // ─── Trusted Event Bindings ─────────────────────────────────

    async createBinding(
        viewer: WebhookViewer,
        input: {
            connectorId: string;
            name: string;
            enabled?: boolean;
            eventTypes?: string[];
            filters?: WebhookBindingFilters;
            actionKind: WebhookBindingActionKind;
            actionConfig: WebhookBindingActionConfig;
            coalescing?: WebhookCoalescingConfig | null;
            rateLimitPerMin?: number;
        },
    ): Promise<WebhookBindingRecord> {
        const connector = await this.getConnectorById(input.connectorId);
        if (!connector || connector.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${input.connectorId}' was not found.`);
        }
        // Subscription boundary: connectors are admin-only unless explicitly opted into user bindings.
        if (!viewer.isAdmin && !connector.allowUserBindings) {
            throw createWebhookError(
                "FORBIDDEN",
                403,
                `Connector '${connector.name}' does not allow non-admin event bindings.`,
            );
        }
        const countRes = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_count_active_bindings($1) AS cnt`,
            [input.connectorId],
        );
        if ((countRes.rows[0]?.cnt ?? 0) >= WEBHOOK_MAX_BINDINGS_PER_CONNECTOR) {
            throw createWebhookError("WEBHOOK_LIMIT_REACHED", 409, `Connector already has ${WEBHOOK_MAX_BINDINGS_PER_CONNECTOR} active bindings.`);
        }
        const name = typeof input.name === "string" ? input.name.trim().slice(0, 128) : "";
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "binding name is required.");
        const eventTypes = validateProviderEvents(connector.provider, input.eventTypes ?? connector.allowedEvents);
        for (const ev of eventTypes) {
            if (!connector.allowedEvents.includes(ev)) {
                throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, `Event '${ev}' is not enabled on connector '${connector.name}'.`);
            }
        }
        const filters = validateWebhookFilters(input.filters);
        if (connector.allowedRepositories.length > 0 && filters.repository !== undefined) {
            const repos = Array.isArray(filters.repository) ? filters.repository : [filters.repository];
            for (const r of repos) {
                if (!connector.allowedRepositories.includes(r)) {
                    throw createWebhookError("FORBIDDEN", 403, `Repository '${r}' is outside connector '${connector.name}' allowedRepositories.`);
                }
            }
        }
        if (input.actionKind !== "create_session" && input.actionKind !== "raise_signal" && input.actionKind !== "enqueue_prompt") {
            throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "actionKind must be 'create_session', 'raise_signal', or 'enqueue_prompt'.");
        }
        const actionConfig = validateActionConfig(input.actionKind, input.actionConfig);
        // Preserve admin template policy boundary: non-admins cannot override create_session promptTemplate.
        if (input.actionKind === "create_session" && !viewer.isAdmin && actionConfig.promptTemplate) {
            throw createWebhookError("FORBIDDEN", 403, "Only administrators may override an approved session template's promptTemplate.");
        }
        if (input.actionKind === "create_session" && actionConfig.templateId) {
            const tpl = await this.getTemplateById(actionConfig.templateId);
            if (!tpl || tpl.revokedAt || !tpl.enabled) {
                throw createWebhookError("NOT_FOUND", 404, `Approved template '${actionConfig.templateId}' was not found or is disabled.`);
            }
        }
        if ((input.actionKind === "raise_signal" || input.actionKind === "enqueue_prompt") && actionConfig.targetSessionId) {
            await this.assertTargetSessionWritable(viewer, actionConfig.targetSessionId);
        }
        const coalescing = input.actionKind === "create_session"
            ? validateCoalescingConfig(input.coalescing)
            : null;
        if (input.actionKind !== "create_session" && input.coalescing) {
            throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "coalescing is only valid on create_session bindings.");
        }
        if (!viewer.isAdmin && coalescing?.promptTemplate) {
            throw createWebhookError("FORBIDDEN", 403, "Only administrators may customize coalescing promptTemplate on create_session bindings.");
        }
        const rateLimit = validateRateLimit(input.rateLimitPerMin);
        const bindingId = `whb_${crypto.randomUUID()}`;

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_create_binding($1, $2, $3, $4, $5::text[], $6::jsonb, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15)`,
            [
                bindingId,
                input.connectorId,
                name,
                input.enabled !== false,
                eventTypes,
                JSON.stringify(filters),
                input.actionKind,
                JSON.stringify(actionConfig),
                coalescing ? JSON.stringify(coalescing) : null,
                rateLimit,
                viewer.principal.provider,
                viewer.principal.subject,
                viewer.principal.displayName ?? null,
                viewer.principal.email ?? null,
                viewer.isAdmin === true,
            ],
        );
        await this.audit("create", "binding", bindingId, viewer.principal, {
            connectorId: input.connectorId,
            actionKind: input.actionKind,
        });
        return mapBinding(res.rows[0]);
    }

    async listBindings(viewer: WebhookViewer, connectorId?: string): Promise<WebhookBindingRecord[]> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_list_bindings($1, $2, $3, $4)`,
            [viewer.isAdmin === true, viewer.principal.provider, viewer.principal.subject, connectorId ?? null],
        );
        return res.rows.map(mapBinding);
    }

    async listActiveBindingsForConnector(connectorId: string): Promise<WebhookBindingRecord[]> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_list_active_bindings($1)`,
            [connectorId],
        );
        return res.rows.map(mapBinding);
    }

    async getBindingById(bindingId: string): Promise<WebhookBindingRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_binding($1)`,
            [bindingId],
        );
        return res.rows[0] ? mapBinding(res.rows[0]) : null;
    }

    async updateBinding(
        viewer: WebhookViewer,
        bindingId: string,
        patch: {
            name?: string;
            enabled?: boolean;
            eventTypes?: string[];
            filters?: WebhookBindingFilters;
            actionConfig?: WebhookBindingActionConfig;
            coalescing?: WebhookCoalescingConfig | null;
            rateLimitPerMin?: number;
            expectedRevision?: number;
        },
    ): Promise<WebhookBindingRecord> {
        const existing = await this.getBindingById(bindingId);
        if (!existing || existing.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Binding '${bindingId}' was not found.`);
        }
        requireOwnerOrAdmin(viewer, existing.owner, "update this webhook binding");
        if (existing.createdByAdmin && !viewer.isAdmin) {
            throw createWebhookError(
                "FORBIDDEN",
                403,
                "Admin-created webhook bindings can only be updated by an administrator.",
            );
        }
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== existing.revision) {
            throw createWebhookError("CONFLICT", 409, "Binding revision mismatch.");
        }
        const connector = await this.getConnectorById(existing.connectorId);
        if (!connector || connector.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${existing.connectorId}' was not found.`);
        }
        if (!viewer.isAdmin && !connector.allowUserBindings) {
            throw createWebhookError(
                "FORBIDDEN",
                403,
                `Connector '${connector.name}' does not allow non-admin event bindings.`,
            );
        }
        const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 128) : existing.name;
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "binding name must not be empty.");
        const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
        const eventTypes = patch.eventTypes !== undefined
            ? validateProviderEvents(connector.provider, patch.eventTypes)
            : existing.eventTypes;
        for (const ev of eventTypes) {
            if (!connector.allowedEvents.includes(ev)) {
                throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, `Event '${ev}' is not enabled on connector '${connector.name}'.`);
            }
        }
        const filters = patch.filters !== undefined ? validateWebhookFilters(patch.filters) : existing.filters;
        if (connector.allowedRepositories.length > 0 && filters.repository !== undefined) {
            const repos = Array.isArray(filters.repository) ? filters.repository : [filters.repository];
            for (const r of repos) {
                if (!connector.allowedRepositories.includes(r)) {
                    throw createWebhookError("FORBIDDEN", 403, `Repository '${r}' is outside connector '${connector.name}' allowedRepositories.`);
                }
            }
        }
        const actionConfig = patch.actionConfig !== undefined
            ? validateActionConfig(existing.actionKind, patch.actionConfig)
            : existing.actionConfig;
        if (existing.actionKind === "create_session" && !viewer.isAdmin && patch.actionConfig?.promptTemplate !== undefined) {
            throw createWebhookError("FORBIDDEN", 403, "Only administrators may override an approved session template's promptTemplate.");
        }
        if (existing.actionKind === "create_session" && actionConfig.templateId) {
            const tpl = await this.getTemplateById(actionConfig.templateId);
            if (!tpl || tpl.revokedAt || !tpl.enabled) {
                throw createWebhookError("NOT_FOUND", 404, `Approved template '${actionConfig.templateId}' was not found or is disabled.`);
            }
        }
        if ((existing.actionKind === "raise_signal" || existing.actionKind === "enqueue_prompt")
            && actionConfig.targetSessionId
            && (enabled || actionConfig.targetSessionId !== existing.actionConfig.targetSessionId)) {
            await this.assertTargetSessionWritable(viewer, actionConfig.targetSessionId);
        }
        if (existing.actionKind !== "create_session" && patch.coalescing !== undefined && patch.coalescing !== null) {
            throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "coalescing is only valid on create_session bindings.");
        }
        const coalescing = patch.coalescing !== undefined
            ? (existing.actionKind === "create_session" ? validateCoalescingConfig(patch.coalescing) : null)
            : existing.coalescing ?? null;
        if (existing.actionKind === "create_session" && !viewer.isAdmin && patch.coalescing?.promptTemplate !== undefined) {
            throw createWebhookError("FORBIDDEN", 403, "Only administrators may customize coalescing promptTemplate on create_session bindings.");
        }
        const rateLimit = patch.rateLimitPerMin !== undefined
            ? validateRateLimit(patch.rateLimitPerMin, existing.rateLimitPerMin)
            : existing.rateLimitPerMin;

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_update_binding($1, $2, $3, $4::text[], $5::jsonb, $6::jsonb, $7::jsonb, $8, $9)`,
            [
                bindingId,
                name,
                enabled,
                eventTypes,
                JSON.stringify(filters),
                JSON.stringify(actionConfig),
                coalescing ? JSON.stringify(coalescing) : null,
                rateLimit,
                existing.revision,
            ],
        );
        if (!res.rows[0]) throw createWebhookError("CONFLICT", 409, "Binding was modified concurrently.");
        await this.audit("update", "binding", bindingId, viewer.principal, { enabled });
        return mapBinding(res.rows[0]);
    }

    async revokeBinding(viewer: WebhookViewer, bindingId: string): Promise<WebhookBindingRecord> {
        const existing = await this.getBindingById(bindingId);
        if (!existing) {
            throw createWebhookError("NOT_FOUND", 404, `Binding '${bindingId}' was not found.`);
        }
        requireOwnerOrAdmin(viewer, existing.owner, "revoke this webhook binding");
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_revoke_binding($1)`,
            [bindingId],
        );
        await this.audit("revoke", "binding", bindingId, viewer.principal);
        return mapBinding(res.rows[0]);
    }

    // ─── Rate Limits, Dedupe, Receipts, Outbox & Coalescing ─────

    async checkRateLimit(scopeKey: string, limitPerMin: number): Promise<boolean> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_check_rate_limit($1, $2, now()) AS allowed`,
            [scopeKey, limitPerMin],
        );
        return res.rows[0]?.allowed === true;
    }

    async claimDelivery(scopeKey: string, deliveryKey: string, receiptId: string): Promise<{
        claimed: boolean;
        firstReceiptId: string;
    }> {
        const res = await this.pool.query(
            `SELECT claimed, first_receipt_id FROM ${this.s}.cms_webhook_claim_delivery($1, $2, $3, now())`,
            [scopeKey, deliveryKey, receiptId],
        );
        const row = res.rows[0];
        return {
            claimed: row?.claimed === true,
            firstReceiptId: row?.first_receipt_id ?? receiptId,
        };
    }

    async countOutboxDepth(cap: number): Promise<number> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_count_outbox_depth($1) AS cnt`,
            [cap],
        );
        return Number(res.rows[0]?.cnt) || 0;
    }

    async createReceipt(input: {
        receiptId?: string;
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
        owner?: WebhookPrincipal | null;
        summary?: Record<string, unknown> | null;
        timeline: Array<{ status: WebhookReceiptStatus; at: string; detail?: string }>;
        payloadForOutbox?: Record<string, unknown> | null;
        enqueueOutbox?: boolean;
        maxAttempts?: number;
        /** Optional atomic delivery dedupe claim executed inside the SAME stored-procedure transaction. */
        deliveryClaims?: Array<{ scopeKey: string; deliveryKey: string }>;
        /** Optional atomic signal_endpoint use_count increment inside the SAME stored-procedure transaction. */
        incrementEndpointId?: string;
    }): Promise<WebhookReceiptRecord & { duplicate?: boolean; firstReceiptId?: string; endpointExhausted?: boolean }> {
        const receiptId = input.receiptId ?? `whr_${crypto.randomBytes(16).toString("hex")}`;
        if (input.deliveryClaims && input.deliveryClaims.length > 1) {
            throw createWebhookError("WEBHOOK_INVALID_CONFIG", 500, "createReceipt supports at most one atomic deliveryClaim per receipt.");
        }
        const claim = input.deliveryClaims && input.deliveryClaims.length > 0 ? input.deliveryClaims[0] : null;
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_create_receipt_atomic(
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9, $10, $11, $12,
                $13, $14, $15, $16, $17,
                $18, $19::jsonb, $20::jsonb, $21::jsonb,
                $22::jsonb, $23, $24, $25, $26, $27, now()
            ) AS result`,
            [
                receiptId,
                input.sourceKind,
                input.provider ?? null,
                input.connectorId ?? null,
                input.bindingId ?? null,
                input.endpointId ?? null,
                input.deliveryId ?? null,
                input.eventType ?? null,
                input.actionKind ?? null,
                input.status,
                input.httpStatus ?? null,
                input.errorCode ?? null,
                input.errorMessage ?? null,
                input.sessionId ?? null,
                input.signalId ?? null,
                input.payloadRef ?? null,
                input.coalesceKey ?? null,
                input.replayOfReceiptId ?? null,
                input.owner ? JSON.stringify(input.owner) : null,
                input.summary ? JSON.stringify(input.summary) : null,
                JSON.stringify(input.timeline),
                input.payloadForOutbox ? JSON.stringify(input.payloadForOutbox) : null,
                input.enqueueOutbox === true,
                input.maxAttempts ?? WEBHOOK_DEFAULT_MAX_ATTEMPTS,
                claim?.scopeKey ?? null,
                claim?.deliveryKey ?? null,
                input.incrementEndpointId ?? null,
            ],
        );
        const payload = res.rows[0]?.result ?? {};
        if (payload.endpointExhausted === true) {
            return {
                receiptId,
                sourceKind: input.sourceKind,
                status: "expired",
                timeline: [],
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                endpointExhausted: true,
            };
        }
        const mapped = mapReceipt(payload.receipt);
        if (payload.duplicate === true) {
            return { ...mapped, duplicate: true, firstReceiptId: payload.firstReceiptId };
        }
        return mapped;
    }

    async transitionReceipt(input: {
        receiptId: string;
        status: WebhookReceiptStatus;
        detail?: string;
        errorCode?: string | null;
        errorMessage?: string | null;
        sessionId?: string | null;
        signalId?: string | null;
        httpStatus?: number | null;
    }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.s}.cms_webhook_transition_receipt($1, $2, $3, $4, $5, $6, $7, $8, now())`,
            [
                input.receiptId,
                input.status,
                input.detail ?? null,
                input.errorCode ?? null,
                input.errorMessage ?? null,
                input.sessionId ?? null,
                input.signalId ?? null,
                input.httpStatus ?? null,
            ],
        );
    }

    async recordSignalDisposition(
        receiptId: string,
        disposition: "consumed" | "dropped",
        sessionId?: string | null,
    ): Promise<void> {
        await this.pool.query(
            `SELECT ${this.s}.cms_webhook_record_disposition($1, $2, $3, now())`,
            [receiptId, disposition, sessionId ?? null],
        );
    }

    async claimOutbox(workerId: string, limit = 10, leaseSeconds = 60): Promise<ClaimedOutboxItem[]> {
        const res = await this.pool.query(
            `SELECT outbox_id, receipt_id, attempts, max_attempts, payload_json
             FROM ${this.s}.cms_webhook_claim_outbox($1, $2, $3, now())`,
            [workerId, limit, leaseSeconds],
        );
        return res.rows.map((r) => ({
            outboxId: Number(r.outbox_id),
            receiptId: r.receipt_id,
            attempts: Number(r.attempts) || 0,
            maxAttempts: Number(r.max_attempts) || WEBHOOK_DEFAULT_MAX_ATTEMPTS,
            payloadJson: r.payload_json ?? null,
        }));
    }

    /**
     * Finish routing: transition receipt FIRST, then remove outbox row in ONE transaction.
     */
    async finishOutboxSuccess(input: {
        outboxId: number;
        receiptId: string;
        status: "queued" | "consumed" | "disabled" | "unmatched" | "target_terminal";
        detail?: string;
        sessionId?: string | null;
        signalId?: string | null;
        errorCode?: string | null;
        errorMessage?: string | null;
    }): Promise<void> {
        await this.pool.query(
            `SELECT ${this.s}.cms_webhook_finish_outbox_success($1, $2, $3, $4, $5, $6, $7, $8, now())`,
            [
                input.outboxId,
                input.receiptId,
                input.status,
                input.detail ?? null,
                input.errorCode ?? null,
                input.errorMessage ?? null,
                input.sessionId ?? null,
                input.signalId ?? null,
            ],
        );
    }

    /**
     * Defer a coalescing follower waiting on an active creator WITHOUT burning a retry attempt.
     * Undoes the `attempts + 1` applied by `cms_webhook_claim_outbox`.
     */
    async deferOutboxNoBurn(outboxId: number, delaySeconds = 2, note?: string): Promise<void> {
        const delay = Math.max(1, Math.min(delaySeconds, 30));
        await this.pool.query(
            `SELECT ${this.s}.cms_webhook_defer_outbox_no_burn($1, $2, $3, now())`,
            [outboxId, delay, note ?? null],
        );
    }

    async failOutbox(input: {
        outboxId: number;
        receiptId: string;
        attempts: number;
        maxAttempts: number;
        errorCode: string;
        errorMessage: string;
        retryable: boolean;
        terminalStatus?: WebhookReceiptStatus;
    }): Promise<WebhookReceiptStatus> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_fail_outbox($1, $2, $3, $4, $5, $6, $7, $8, now()) AS status`,
            [
                input.outboxId,
                input.receiptId,
                Math.max(1, input.attempts),
                input.maxAttempts,
                input.errorCode,
                input.errorMessage.slice(0, 512),
                input.retryable,
                input.terminalStatus ?? null,
            ],
        );
        return res.rows[0]?.status ?? "dead_lettered";
    }

    async claimCoalescing(
        bindingId: string,
        coalesceKey: string,
        receiptId: string,
        proposedSessionId: string,
    ): Promise<CoalescingClaimResult> {
        const res = await this.pool.query(
            `SELECT outcome, session_id, creator_receipt_id
             FROM ${this.s}.cms_webhook_claim_coalescing($1, $2, $3, $4, now())`,
            [bindingId, coalesceKey, receiptId, proposedSessionId],
        );
        const row = res.rows[0];
        return {
            outcome: row.outcome,
            sessionId: row.session_id,
            creatorReceiptId: row.creator_receipt_id,
        };
    }

    async markCoalescingReady(
        bindingId: string,
        coalesceKey: string,
        receiptId: string,
        sessionId: string,
    ): Promise<boolean> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_mark_coalescing_ready($1, $2, $3, $4, now()) AS ok`,
            [bindingId, coalesceKey, receiptId, sessionId],
        );
        return res.rows[0]?.ok === true;
    }

    async countLiveSessionsForBinding(bindingId: string, excludeSessionId?: string): Promise<number> {
        const res = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_count_live_sessions_for_binding($1, $2) AS cnt`,
            [bindingId, excludeSessionId ?? null],
        );
        return Number(res.rows[0]?.cnt) || 0;
    }

    // ─── Receipt Queries & Confirmed Replay ─────────────────────

    async getReceiptRaw(receiptId: string): Promise<WebhookReceiptRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_receipt($1)`,
            [receiptId],
        );
        return res.rows[0] ? mapReceipt(res.rows[0]) : null;
    }

    async getReceipt(viewer: WebhookViewer, receiptId: string): Promise<WebhookReceiptRecord> {
        const rec = await this.getReceiptRaw(receiptId);
        if (!rec) throw createWebhookError("NOT_FOUND", 404, `Webhook receipt '${receiptId}' was not found.`);
        if (!viewer.isAdmin && !samePrincipal(viewer.principal, rec.owner)) {
            throw createWebhookError("NOT_FOUND", 404, `Webhook receipt '${receiptId}' was not found.`);
        }
        return rec;
    }

    async listReceipts(
        viewer: WebhookViewer,
        query: {
            status?: string;
            connectorId?: string;
            bindingId?: string;
            endpointId?: string;
            sessionId?: string;
            limit?: number;
        } = {},
    ): Promise<WebhookReceiptRecord[]> {
        const limit = Math.max(1, Math.min(Number(query.limit) || 50, 200));
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_list_receipts($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
                viewer.isAdmin === true,
                viewer.principal.provider,
                viewer.principal.subject,
                query.status ?? null,
                query.connectorId ?? null,
                query.bindingId ?? null,
                query.endpointId ?? null,
                query.sessionId ?? null,
                limit,
            ],
        );
        return res.rows.map(mapReceipt);
    }

    async replayReceipt(
        viewer: WebhookViewer,
        receiptId: string,
        opts: { confirm?: boolean },
    ): Promise<WebhookReceiptRecord> {
        if (opts.confirm !== true) {
            throw createWebhookError(
                "WEBHOOK_REPLAY_CONFIRM_REQUIRED",
                400,
                "Replaying a webhook receipt requires explicit confirmation (confirm: true).",
            );
        }
        const original = await this.getReceipt(viewer, receiptId);
        // Only terminal failed receipts (dead_lettered / target_terminal) with no active
        // automatic outbox retry are eligible for manual replay — never fork an active retry!
        if (!["dead_lettered", "target_terminal"].includes(original.status)) {
            throw createWebhookError(
                "CONFLICT",
                409,
                `Receipt '${receiptId}' has status '${original.status}'; only dead-lettered or target-terminal receipts can be manually replayed.`,
            );
        }
        const activeOutboxRes = await this.pool.query(
            `SELECT ${this.s}.cms_webhook_has_active_outbox($1) AS active`,
            [receiptId],
        );
        if (activeOutboxRes.rows[0]?.active === true) {
            throw createWebhookError(
                "CONFLICT",
                409,
                `Receipt '${receiptId}' still has an active automatic retry in the outbox.`,
            );
        }
        if (original.replayExpiresAt && Date.parse(original.replayExpiresAt) <= Date.now()) {
            throw createWebhookError("WEBHOOK_REPLAY_EXPIRED", 410, "Replay window for this webhook receipt has expired.");
        }
        // Re-verify associated endpoint / connector / binding has not been revoked before replay.
        if (original.endpointId) {
            const ep = await this.getSignalEndpointById(original.endpointId);
            if (!ep || ep.revokedAt || (ep.expiresAt && Date.parse(ep.expiresAt) <= Date.now())) {
                throw createWebhookError("WEBHOOK_DISABLED", 409, "Signal endpoint has been revoked or expired; replay refused.");
            }
        }
        if (original.connectorId) {
            const conn = await this.getConnectorById(original.connectorId);
            if (!conn || conn.revokedAt || !conn.enabled) {
                throw createWebhookError("WEBHOOK_CONNECTOR_DISABLED", 409, "Connector has been revoked or disabled; replay refused.");
            }
        }
        if (original.bindingId) {
            const bind = await this.getBindingById(original.bindingId);
            if (!bind || bind.revokedAt || !bind.enabled) {
                throw createWebhookError("WEBHOOK_BINDING_DISABLED", 409, "Binding has been revoked or disabled; replay refused.");
            }
        }

        const payloadRes = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_payload($1)`,
            [receiptId],
        );
        const payloadRow = payloadRes.rows[0];
        if (!payloadRow || (payloadRow.expires_at && new Date(payloadRow.expires_at).getTime() <= Date.now())) {
            throw createWebhookError("WEBHOOK_REPLAY_EXPIRED", 410, "Stored payload for this receipt is no longer available for replay.");
        }

        const newReceiptId = `whr_${crypto.randomBytes(16).toString("hex")}`;
        const replayPayload = { ...(payloadRow.payload_json ?? {}) };
        let newSignalId = original.signalId;
        if (replayPayload.kind === "signal_endpoint") {
            // Mint a fresh signalId for signal-endpoint replay so the session's dedupe window does not drop it.
            newSignalId = `whr_replay_${newReceiptId}`;
            replayPayload.signalId = newSignalId;
        }

        const nowIso = new Date().toISOString();
        const replayed = await this.createReceipt({
            receiptId: newReceiptId,
            sourceKind: original.sourceKind,
            provider: original.provider,
            connectorId: original.connectorId,
            bindingId: original.bindingId,
            endpointId: original.endpointId,
            deliveryId: original.deliveryId,
            eventType: original.eventType,
            actionKind: original.actionKind,
            status: "matched",
            signalId: newSignalId,
            coalesceKey: original.coalesceKey,
            replayOfReceiptId: original.receiptId,
            owner: original.owner,
            summary: original.summary,
            timeline: [{ status: "matched", at: nowIso, detail: `replayed from ${original.receiptId}` }],
            payloadForOutbox: replayPayload,
            enqueueOutbox: true,
        });
        await this.audit("replay", "receipt", original.receiptId, viewer.principal, {
            newReceiptId: replayed.receiptId,
        });
        return replayed;
    }

    // ─── Retention & Metrics ────────────────────────────────────

    async getRetentionPolicy(): Promise<WebhookRetentionPolicy> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_get_retention_policy()`,
        );
        return mapRetentionPolicy(res.rows[0]);
    }

    async updateRetentionPolicy(
        viewer: WebhookViewer,
        patch: {
            terminalReceiptDays?: number;
            replayWindowDays?: number;
            dedupeRetentionDays?: number;
            sweepBatchSize?: number;
            expectedRevision?: number;
        },
    ): Promise<WebhookRetentionPolicy> {
        requireAdmin(viewer, "update webhook retention policy");
        const current = await this.getRetentionPolicy();
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== current.revision) {
            throw createWebhookError("CONFLICT", 409, "Retention policy revision mismatch.");
        }
        const checkInt = (v: unknown, fallback: number, min: number, max: number, name: string): number => {
            if (v === undefined || v === null) return fallback;
            if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
                throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, `${name} must be an integer between ${min} and ${max}.`);
            }
            return v;
        };
        const terminalReceiptDays = checkInt(patch.terminalReceiptDays, current.terminalReceiptDays, 1, 365, "terminalReceiptDays");
        const replayWindowDays = checkInt(patch.replayWindowDays, current.replayWindowDays, 1, 365, "replayWindowDays");
        const dedupeRetentionDays = checkInt(patch.dedupeRetentionDays, current.dedupeRetentionDays, 1, 3650, "dedupeRetentionDays");
        const sweepBatchSize = checkInt(patch.sweepBatchSize, current.sweepBatchSize, 10, 5000, "sweepBatchSize");

        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.cms_webhook_update_retention_policy($1, $2, $3, $4, $5::jsonb, $6)`,
            [terminalReceiptDays, replayWindowDays, dedupeRetentionDays, sweepBatchSize, JSON.stringify(viewer.principal), current.revision],
        );
        if (!res.rows[0]) throw createWebhookError("CONFLICT", 409, "Retention policy was modified concurrently.");
        await this.audit("update", "retention_policy", "1", viewer.principal, {
            terminalReceiptDays,
            replayWindowDays,
            dedupeRetentionDays,
            sweepBatchSize,
        });
        return mapRetentionPolicy(res.rows[0]);
    }

    async runRetentionSweep(): Promise<{
        purgedPayloads: number;
        purgedReceipts: number;
        purgedRates: number;
        purgedDeliveries: number;
        purgedCoalescing: number;
    }> {
        const res = await this.pool.query(`SELECT * FROM ${this.s}.cms_webhook_retention_sweep(now())`);
        const row = res.rows[0] ?? {};
        return {
            purgedPayloads: Number(row.purged_payloads) || 0,
            purgedReceipts: Number(row.purged_receipts) || 0,
            purgedRates: Number(row.purged_rates) || 0,
            purgedDeliveries: Number(row.purged_deliveries) || 0,
            purgedCoalescing: Number(row.purged_coalescing) || 0,
        };
    }

    async getMetrics(): Promise<WebhookMetricsSummary> {
        const res = await this.pool.query(`SELECT ${this.s}.cms_webhook_get_metrics() AS metrics`);
        const m = res.rows[0]?.metrics ?? {};
        return {
            receiptsByStatus: (m.receiptsByStatus ?? {}) as Record<string, number>,
            outboxPending: Number(m.outboxPending) || 0,
            outboxLeased: Number(m.outboxLeased) || 0,
            deadLetterCount: Number(m.deadLetterCount) || 0,
            oldestDeadLetterAgeSeconds: m.oldestDeadLetterAgeSeconds != null ? Number(m.oldestDeadLetterAgeSeconds) : null,
            activeConnectors: Number(m.activeConnectors) || 0,
            activeBindings: Number(m.activeBindings) || 0,
            activeTemplates: Number(m.activeTemplates) || 0,
            activeEndpoints: Number(m.activeEndpoints) || 0,
            retentionPolicy: mapRetentionPolicy(m.retentionPolicy ?? {}),
        };
    }
}
