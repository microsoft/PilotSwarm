/**
 * PostgreSQL CMS store for PilotSwarm durable signal endpoints, webhook connectors,
 * trusted bindings, approved session templates, atomic coalescing, receipts,
 * outbox leasing, sliding-window rate limits, retention policy, and audit log.
 *
 * @module
 */
import crypto from "node:crypto";
import type pg from "pg";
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
        client: pg.Pool | pg.PoolClient,
        action: string,
        resourceKind: string,
        resourceId: string,
        actor: WebhookPrincipal | null | undefined,
        detail?: Record<string, unknown>,
    ): Promise<void> {
        await client.query(
            `INSERT INTO ${this.s}.webhook_audit_log (action, resource_kind, resource_id, actor, detail)
             VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)`,
            [action, resourceKind, resourceId, actor ? JSON.stringify(actor) : null, detail ? JSON.stringify(detail) : null],
        );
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
        const sessRes = await this.pool.query(
            `SELECT session_id, state, deleted_at, is_system, session_kind FROM ${this.s}.sessions WHERE session_id = $1`,
            [input.sessionId],
        );
        const sess = sessRes.rows[0];
        if (!sess || sess.deleted_at) {
            throw createWebhookError("NOT_FOUND", 404, `Session ${input.sessionId.slice(0, 8)} was not found.`);
        }
        if (sess.is_system) {
            throw createWebhookError("FORBIDDEN", 403, "Signal webhook endpoints cannot target system sessions.");
        }
        if (sess.session_kind === "workflow") {
            throw createWebhookError("INVALID_SIGNAL", 409, "Signal webhook endpoints cannot target Workflow sessions.");
        }
        if (["failed", "cancelled", "completed"].includes(sess.state)) {
            throw createWebhookError("SESSION_TERMINAL", 410, `Session ${input.sessionId.slice(0, 8)} is terminal (${sess.state}).`);
        }

        const endpointId = `sgep_${crypto.randomBytes(8).toString("hex")}`;
        const { token, tokenHash } = mintCapabilityToken();
        const expiresAt = new Date(Date.now() + ttlSec * 1000);

        const res = await this.pool.query(
            `INSERT INTO ${this.s}.signal_endpoints (
                endpoint_id, token_hash, session_id, signal_name, label,
                hmac_secret_ref, wake, rate_limit_per_min, max_uses, created_by, expires_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
             RETURNING *`,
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
        await this.audit(this.pool, "create", "signal_endpoint", endpointId, viewer.principal, {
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
            `SELECT * FROM ${this.s}.signal_endpoints WHERE session_id = $1 ORDER BY created_at DESC LIMIT 200`,
            [sessionId],
        );
        return res.rows.map(mapEndpoint);
    }

    async getSignalEndpointById(endpointId: string): Promise<SignalEndpointRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.signal_endpoints WHERE endpoint_id = $1`,
            [endpointId],
        );
        return res.rows[0] ? mapEndpoint(res.rows[0]) : null;
    }

    async revokeSignalEndpoint(viewer: WebhookViewer, endpointId: string): Promise<SignalEndpointRecord> {
        const existing = await this.pool.query(
            `SELECT * FROM ${this.s}.signal_endpoints WHERE endpoint_id = $1`,
            [endpointId],
        );
        if (!existing.rows[0]) {
            throw createWebhookError("NOT_FOUND", 404, `Signal endpoint '${endpointId}' was not found.`);
        }
        const record = mapEndpoint(existing.rows[0]);
        // Allow endpoint creator, OR the target session's owner, OR an unrestricted admin.
        let isSessionOwner = false;
        if (!viewer.isAdmin && !samePrincipal(viewer.principal, record.createdBy)) {
            const ownerRes = await this.pool.query(
                `SELECT u.provider, u.subject
                 FROM ${this.s}.session_owners so
                 JOIN ${this.s}.users u ON u.user_id = so.user_id
                 WHERE so.session_id = $1`,
                [record.sessionId],
            );
            const row = ownerRes.rows[0];
            if (row && row.provider === viewer.principal.provider && row.subject === viewer.principal.subject) {
                isSessionOwner = true;
            }
        }
        if (!isSessionOwner) {
            requireOwnerOrAdmin(viewer, record.createdBy, "revoke this signal endpoint");
        }

        const res = await this.pool.query(
            `UPDATE ${this.s}.signal_endpoints
             SET revoked_at = COALESCE(revoked_at, now())
             WHERE endpoint_id = $1
             RETURNING *`,
            [endpointId],
        );
        await this.audit(this.pool, "revoke", "signal_endpoint", endpointId, viewer.principal, {
            sessionId: record.sessionId,
        });
        return mapEndpoint(res.rows[0]);
    }

    async lookupLiveSignalEndpoint(tokenHash: string): Promise<{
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
            `SELECT * FROM ${this.s}.cms_webhook_consume_signal_endpoint($1, now())`,
            [tokenHash],
        );
        const row = res.rows[0];
        if (!row || !row.found) return null;
        return {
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
    }> {
        const res = await this.pool.query(
            `SELECT state, deleted_at, is_system, session_kind FROM ${this.s}.sessions WHERE session_id = $1`,
            [sessionId],
        );
        const row = res.rows[0];
        if (!row) {
            return { exists: false, deleted: false, isSystem: false, sessionKind: null, state: null };
        }
        return {
            exists: true,
            deleted: row.deleted_at != null,
            isSystem: row.is_system === true,
            sessionKind: row.session_kind ?? null,
            state: row.state ?? null,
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
        const allowUserBindings = input.allowUserBindings === true;
        const allowedRepositories = Array.isArray(input.allowedRepositories)
            ? [...new Set(input.allowedRepositories.filter((r): r is string => typeof r === "string" && Boolean(r.trim())).map((r) => r.trim().slice(0, 256)))]
            : [];
        const rateLimit = validateRateLimit(input.rateLimitPerMin, 120);
        const connectorId = `whc_${crypto.randomUUID()}`;

        const res = await this.pool.query(
            `INSERT INTO ${this.s}.webhook_connectors (
                connector_id, provider, name, enabled, auth_config, allowed_events,
                allow_user_bindings, allowed_repositories, rate_limit_per_min, created_by
             ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[], $7, $8::text[], $9, $10::jsonb)
             RETURNING *`,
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
        await this.audit(this.pool, "create", "connector", connectorId, viewer.principal, {
            provider: input.provider,
            name,
            allowUserBindings,
            allowedRepositories,
        });
        return mapConnector(res.rows[0]);
    }

    async listConnectors(viewer: WebhookViewer): Promise<WebhookConnectorRecord[]> {
        // Non-admins only see connectors explicitly opted into user bindings.
        const sql = viewer.isAdmin
            ? `SELECT * FROM ${this.s}.webhook_connectors ORDER BY created_at DESC LIMIT 200`
            : `SELECT * FROM ${this.s}.webhook_connectors WHERE revoked_at IS NULL AND enabled = TRUE AND allow_user_bindings = TRUE ORDER BY created_at DESC LIMIT 200`;
        const res = await this.pool.query(sql);
        return res.rows.map(mapConnector);
    }

    async getConnectorById(connectorId: string): Promise<WebhookConnectorRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_connectors WHERE connector_id = $1`,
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
            `UPDATE ${this.s}.webhook_connectors
             SET name = $2, enabled = $3, auth_config = $4::jsonb, allowed_events = $5::text[],
                 allow_user_bindings = $6, allowed_repositories = $7::text[],
                 rate_limit_per_min = $8, revision = revision + 1, updated_at = now()
             WHERE connector_id = $1 AND revision = $9
             RETURNING *`,
            [connectorId, name, enabled, JSON.stringify(authConfig), allowedEvents, allowUserBindings, allowedRepositories, rateLimit, existing.revision],
        );
        if (!res.rows[0]) {
            throw createWebhookError("CONFLICT", 409, "Connector was modified concurrently.");
        }
        await this.audit(this.pool, "update", "connector", connectorId, viewer.principal, {
            enabled,
            secretRotated: patch.authConfig !== undefined,
        });
        return mapConnector(res.rows[0]);
    }

    async revokeConnector(viewer: WebhookViewer, connectorId: string): Promise<WebhookConnectorRecord> {
        requireAdmin(viewer, "revoke a webhook connector");
        const res = await this.pool.query(
            `UPDATE ${this.s}.webhook_connectors
             SET enabled = FALSE, revoked_at = COALESCE(revoked_at, now()), revision = revision + 1, updated_at = now()
             WHERE connector_id = $1
             RETURNING *`,
            [connectorId],
        );
        if (!res.rows[0]) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${connectorId}' was not found.`);
        }
        await this.audit(this.pool, "revoke", "connector", connectorId, viewer.principal);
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
            `INSERT INTO ${this.s}.webhook_session_templates (template_id, name, enabled, config, created_by)
             VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
             RETURNING *`,
            [templateId, name, input.enabled !== false, JSON.stringify(config), JSON.stringify(viewer.principal)],
        );
        await this.audit(this.pool, "create", "template", templateId, viewer.principal, { name, agentName: config.agentName });
        return mapTemplate(res.rows[0]);
    }

    async listTemplates(viewer: WebhookViewer): Promise<WebhookSessionTemplateRecord[]> {
        const sql = viewer.isAdmin
            ? `SELECT * FROM ${this.s}.webhook_session_templates ORDER BY created_at DESC LIMIT 200`
            : `SELECT * FROM ${this.s}.webhook_session_templates WHERE revoked_at IS NULL AND enabled = TRUE ORDER BY created_at DESC LIMIT 200`;
        const res = await this.pool.query(sql);
        return res.rows.map(mapTemplate);
    }

    async getTemplateById(templateId: string): Promise<WebhookSessionTemplateRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_session_templates WHERE template_id = $1`,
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
            `UPDATE ${this.s}.webhook_session_templates
             SET name = $2, enabled = $3, config = $4::jsonb, revision = revision + 1, updated_at = now()
             WHERE template_id = $1 AND revision = $5
             RETURNING *`,
            [templateId, name, enabled, JSON.stringify(config), existing.revision],
        );
        if (!res.rows[0]) throw createWebhookError("CONFLICT", 409, "Template was modified concurrently.");
        await this.audit(this.pool, "update", "template", templateId, viewer.principal, { enabled });
        return mapTemplate(res.rows[0]);
    }

    async revokeTemplate(viewer: WebhookViewer, templateId: string): Promise<WebhookSessionTemplateRecord> {
        requireAdmin(viewer, "revoke a webhook session template");
        const res = await this.pool.query(
            `UPDATE ${this.s}.webhook_session_templates
             SET enabled = FALSE, revoked_at = COALESCE(revoked_at, now()), revision = revision + 1, updated_at = now()
             WHERE template_id = $1
             RETURNING *`,
            [templateId],
        );
        if (!res.rows[0]) throw createWebhookError("NOT_FOUND", 404, `Template '${templateId}' was not found.`);
        await this.audit(this.pool, "revoke", "template", templateId, viewer.principal);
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
            `SELECT count(*)::int AS cnt FROM ${this.s}.webhook_bindings WHERE connector_id = $1 AND revoked_at IS NULL`,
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
            `INSERT INTO ${this.s}.webhook_bindings (
                binding_id, connector_id, name, enabled, event_types, filters,
                action_kind, action_config, coalescing_config, rate_limit_per_min,
                owner_provider, owner_subject, owner_display, owner_email, created_by_admin
             ) VALUES ($1, $2, $3, $4, $5::text[], $6::jsonb, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15)
             RETURNING *`,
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
        await this.audit(this.pool, "create", "binding", bindingId, viewer.principal, {
            connectorId: input.connectorId,
            actionKind: input.actionKind,
        });
        return mapBinding(res.rows[0]);
    }

    async listBindings(viewer: WebhookViewer, connectorId?: string): Promise<WebhookBindingRecord[]> {
        const params: unknown[] = [];
        const clauses: string[] = [];
        if (!viewer.isAdmin) {
            params.push(viewer.principal.provider, viewer.principal.subject);
            clauses.push(`owner_provider = $${params.length - 1} AND owner_subject = $${params.length}`);
        }
        if (connectorId) {
            params.push(connectorId);
            clauses.push(`connector_id = $${params.length}`);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_bindings ${where} ORDER BY created_at DESC LIMIT 200`,
            params,
        );
        return res.rows.map(mapBinding);
    }

    async listActiveBindingsForConnector(connectorId: string): Promise<WebhookBindingRecord[]> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_bindings
             WHERE connector_id = $1 AND enabled = TRUE AND revoked_at IS NULL
             ORDER BY created_at ASC`,
            [connectorId],
        );
        return res.rows.map(mapBinding);
    }

    async getBindingById(bindingId: string): Promise<WebhookBindingRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_bindings WHERE binding_id = $1`,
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
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== existing.revision) {
            throw createWebhookError("CONFLICT", 409, "Binding revision mismatch.");
        }
        const connector = await this.getConnectorById(existing.connectorId);
        if (!connector || connector.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${existing.connectorId}' was not found.`);
        }
        const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 128) : existing.name;
        if (!name) throw createWebhookError("WEBHOOK_INVALID_CONFIG", 400, "binding name must not be empty.");
        const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
        const eventTypes = patch.eventTypes !== undefined
            ? validateProviderEvents(connector.provider, patch.eventTypes)
            : existing.eventTypes;
        const filters = patch.filters !== undefined ? validateWebhookFilters(patch.filters) : existing.filters;
        const actionConfig = patch.actionConfig !== undefined
            ? validateActionConfig(existing.actionKind, patch.actionConfig)
            : existing.actionConfig;
        if (existing.actionKind === "create_session" && !viewer.isAdmin && patch.actionConfig?.promptTemplate !== undefined) {
            throw createWebhookError("FORBIDDEN", 403, "Only administrators may override an approved session template's promptTemplate.");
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
            `UPDATE ${this.s}.webhook_bindings
             SET name = $2, enabled = $3, event_types = $4::text[], filters = $5::jsonb,
                 action_config = $6::jsonb, coalescing_config = $7::jsonb,
                 rate_limit_per_min = $8, revision = revision + 1, updated_at = now()
             WHERE binding_id = $1 AND revision = $9
             RETURNING *`,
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
        await this.audit(this.pool, "update", "binding", bindingId, viewer.principal, { enabled });
        return mapBinding(res.rows[0]);
    }

    async revokeBinding(viewer: WebhookViewer, bindingId: string): Promise<WebhookBindingRecord> {
        const existing = await this.getBindingById(bindingId);
        if (!existing) {
            throw createWebhookError("NOT_FOUND", 404, `Binding '${bindingId}' was not found.`);
        }
        requireOwnerOrAdmin(viewer, existing.owner, "revoke this webhook binding");
        const res = await this.pool.query(
            `UPDATE ${this.s}.webhook_bindings
             SET enabled = FALSE, revoked_at = COALESCE(revoked_at, now()), revision = revision + 1, updated_at = now()
             WHERE binding_id = $1
             RETURNING *`,
            [bindingId],
        );
        await this.audit(this.pool, "revoke", "binding", bindingId, viewer.principal);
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
            `SELECT count(*)::int AS cnt FROM (SELECT 1 FROM ${this.s}.webhook_outbox LIMIT $1) s`,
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
        /** Optional atomic delivery dedupe claim(s) executed inside the SAME transaction. */
        deliveryClaims?: Array<{ scopeKey: string; deliveryKey: string }>;
        /** Optional atomic signal_endpoint use_count increment inside the SAME transaction. */
        incrementEndpointId?: string;
    }): Promise<WebhookReceiptRecord & { duplicate?: boolean; firstReceiptId?: string; endpointExhausted?: boolean }> {
        const receiptId = input.receiptId ?? `whr_${crypto.randomBytes(16).toString("hex")}`;
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");

            if (input.deliveryClaims && input.deliveryClaims.length > 0) {
                for (const claim of input.deliveryClaims) {
                    const cRes = await client.query(
                        `SELECT claimed, first_receipt_id FROM ${this.s}.cms_webhook_claim_delivery($1, $2, $3, now())`,
                        [claim.scopeKey, claim.deliveryKey, receiptId],
                    );
                    if (cRes.rows[0]?.claimed !== true) {
                        const firstId = cRes.rows[0]?.first_receipt_id ?? receiptId;
                        await client.query("ROLLBACK");
                        // Reuse the ALREADY-checked-out `client` (zero nested pool acquisition -> zero pool exhaustion!).
                        await client.query("BEGIN");
                        const polRes = await client.query(
                            `SELECT terminal_receipt_days FROM ${this.s}.webhook_retention_policy WHERE policy_id = 1`,
                        );
                        const dupRetainDays = Number(polRes.rows[0]?.terminal_receipt_days) || WEBHOOK_DEFAULT_RETENTION_DAYS;
                        const dupNow = new Date();
                        const dupRetainUntil = new Date(dupNow.getTime() + dupRetainDays * 86_400_000);
                        const dupRes = await client.query(
                            `INSERT INTO ${this.s}.webhook_receipts (
                                receipt_id, source_kind, provider, connector_id, binding_id, endpoint_id,
                                delivery_id, event_type, action_kind, status, http_status, session_id,
                                signal_id, retain_until, owner, summary, timeline
                             ) VALUES (
                                $1, $2, $3, $4, $5, $6,
                                $7, $8, $9, 'duplicate', 202, $10,
                                $11, $12, $13::jsonb, $14::jsonb, $15::jsonb
                             ) RETURNING *`,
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
                                input.sessionId ?? null,
                                input.signalId ?? null,
                                dupRetainUntil,
                                input.owner ? JSON.stringify(input.owner) : null,
                                input.summary ? JSON.stringify(input.summary) : null,
                                JSON.stringify([{ status: "duplicate", at: dupNow.toISOString(), detail: `duplicate of ${firstId}` }]),
                            ],
                        );
                        await client.query("COMMIT");
                        return { ...mapReceipt(dupRes.rows[0]), duplicate: true, firstReceiptId: firstId };
                    }
                }
            }

            if (input.incrementEndpointId) {
                const incRes = await client.query(
                    `SELECT ${this.s}.cms_webhook_increment_endpoint_use($1, now()) AS ok`,
                    [input.incrementEndpointId],
                );
                if (incRes.rows[0]?.ok !== true) {
                    await client.query("ROLLBACK");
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
            }

            const policyRes = await client.query(
                `SELECT terminal_receipt_days, replay_window_days FROM ${this.s}.webhook_retention_policy WHERE policy_id = 1`,
            );
            const retainDays = Number(policyRes.rows[0]?.terminal_receipt_days) || WEBHOOK_DEFAULT_RETENTION_DAYS;
            const replayDays = Number(policyRes.rows[0]?.replay_window_days) || WEBHOOK_DEFAULT_RETENTION_DAYS;
            const isRetainable = [
                "queued", "consumed", "dropped", "rejected", "duplicate", "unmatched",
                "rate_limited", "disabled", "expired", "target_terminal", "dead_lettered",
            ].includes(input.status);
            const now = new Date();
            const retainUntil = isRetainable ? new Date(now.getTime() + retainDays * 86_400_000) : null;
            const payloadExpiresAt = new Date(now.getTime() + replayDays * 86_400_000);

            const recRes = await client.query(
                `INSERT INTO ${this.s}.webhook_receipts (
                    receipt_id, source_kind, provider, connector_id, binding_id, endpoint_id,
                    delivery_id, event_type, action_kind, status, http_status, error_code,
                    error_message, session_id, signal_id, payload_ref, coalesce_key,
                    replay_of_receipt_id, retain_until, owner, summary, timeline
                 ) VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10, $11, $12,
                    $13, $14, $15, $16, $17,
                    $18, $19, $20::jsonb, $21::jsonb, $22::jsonb
                 ) RETURNING *`,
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
                    retainUntil,
                    input.owner ? JSON.stringify(input.owner) : null,
                    input.summary ? JSON.stringify(input.summary) : null,
                    JSON.stringify(input.timeline),
                ],
            );

            if (input.payloadForOutbox) {
                await client.query(
                    `INSERT INTO ${this.s}.webhook_payloads (receipt_id, payload_json, expires_at)
                     VALUES ($1, $2::jsonb, $3)`,
                    [receiptId, JSON.stringify(input.payloadForOutbox), payloadExpiresAt],
                );
            }

            if (input.enqueueOutbox) {
                await client.query(
                    `INSERT INTO ${this.s}.webhook_outbox (receipt_id, max_attempts)
                     VALUES ($1, $2)`,
                    [receiptId, input.maxAttempts ?? WEBHOOK_DEFAULT_MAX_ATTEMPTS],
                );
            }

            await client.query("COMMIT");
            return mapReceipt(recRes.rows[0]);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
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
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(
                `SELECT ${this.s}.cms_webhook_transition_receipt($1, $2, $3, $4, $5, $6, $7, NULL, now())`,
                [
                    input.receiptId,
                    input.status,
                    input.detail ?? null,
                    input.errorCode ?? null,
                    input.errorMessage ?? null,
                    input.sessionId ?? null,
                    input.signalId ?? null,
                ],
            );
            await client.query(`DELETE FROM ${this.s}.webhook_outbox WHERE outbox_id = $1`, [input.outboxId]);
            if (input.status === "consumed" || input.status === "disabled" || input.status === "unmatched") {
                await client.query(
                    `UPDATE ${this.s}.webhook_payloads SET expires_at = LEAST(expires_at, now()) WHERE receipt_id = $1`,
                    [input.receiptId],
                );
            }
            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }

    /**
     * Defer a coalescing follower waiting on an active creator WITHOUT burning a retry attempt.
     * Undoes the `attempts + 1` applied by `cms_webhook_claim_outbox`.
     */
    async deferOutboxNoBurn(outboxId: number, delaySeconds = 2, note?: string): Promise<void> {
        const delay = Math.max(1, Math.min(delaySeconds, 30));
        await this.pool.query(
            `UPDATE ${this.s}.webhook_outbox
             SET attempts = GREATEST(0, attempts - 1),
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 next_attempt_at = now() + make_interval(secs => $2),
                 last_error = COALESCE($3, last_error),
                 updated_at = now()
             WHERE outbox_id = $1`,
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
        // attempts was already incremented atomically by cms_webhook_claim_outbox on claim.
        const currentAttempts = Math.max(1, input.attempts);
        const shouldDeadLetter = !input.retryable || currentAttempts >= input.maxAttempts;
        const targetStatus: WebhookReceiptStatus = shouldDeadLetter
            ? (input.terminalStatus ?? "dead_lettered")
            : "routing_failed";

        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(
                `SELECT ${this.s}.cms_webhook_transition_receipt($1, $2, $3, $4, $5, NULL, NULL, NULL, now())`,
                [
                    input.receiptId,
                    targetStatus,
                    shouldDeadLetter
                        ? `routing ended after ${currentAttempts} attempt(s): ${input.errorCode}`
                        : `attempt ${currentAttempts}/${input.maxAttempts} failed: ${input.errorCode}`,
                    input.errorCode,
                    input.errorMessage.slice(0, 512),
                ],
            );
            if (shouldDeadLetter) {
                await client.query(`DELETE FROM ${this.s}.webhook_outbox WHERE outbox_id = $1`, [input.outboxId]);
            } else {
                const backoffSec = Math.min(300, Math.max(2, Math.pow(2, currentAttempts)));
                await client.query(
                    `UPDATE ${this.s}.webhook_outbox
                     SET lease_owner = NULL,
                         lease_expires_at = NULL,
                         next_attempt_at = now() + make_interval(secs => $2),
                         last_error = $3,
                         updated_at = now()
                     WHERE outbox_id = $1`,
                    [input.outboxId, backoffSec, `${input.errorCode}: ${input.errorMessage.slice(0, 400)}`],
                );
            }
            await client.query("COMMIT");
            return targetStatus;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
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
        const params: unknown[] = [bindingId];
        const excludeClause = excludeSessionId ? (params.push(excludeSessionId), ` AND r.session_id <> $2`) : "";
        const res = await this.pool.query(
            `SELECT count(DISTINCT r.session_id)::int AS cnt
             FROM ${this.s}.webhook_receipts r
             JOIN ${this.s}.sessions sess ON sess.session_id = r.session_id
             WHERE r.binding_id = $1
               AND r.action_kind = 'create_session'
               AND r.session_id IS NOT NULL
               AND sess.deleted_at IS NULL
               AND sess.state NOT IN ('completed', 'failed', 'cancelled')${excludeClause}`,
            params,
        );
        return Number(res.rows[0]?.cnt) || 0;
    }

    // ─── Receipt Queries & Confirmed Replay ─────────────────────

    async getReceiptRaw(receiptId: string): Promise<WebhookReceiptRecord | null> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_receipts WHERE receipt_id = $1`,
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
        const params: unknown[] = [];
        const clauses: string[] = [];
        if (!viewer.isAdmin) {
            params.push(viewer.principal.provider, viewer.principal.subject);
            clauses.push(`owner->>'provider' = $${params.length - 1} AND owner->>'subject' = $${params.length}`);
        }
        if (query.status) {
            params.push(query.status);
            clauses.push(`status = $${params.length}`);
        }
        if (query.connectorId) {
            params.push(query.connectorId);
            clauses.push(`connector_id = $${params.length}`);
        }
        if (query.bindingId) {
            params.push(query.bindingId);
            clauses.push(`binding_id = $${params.length}`);
        }
        if (query.endpointId) {
            params.push(query.endpointId);
            clauses.push(`endpoint_id = $${params.length}`);
        }
        if (query.sessionId) {
            params.push(query.sessionId);
            clauses.push(`session_id = $${params.length}`);
        }
        const limit = Math.max(1, Math.min(Number(query.limit) || 50, 200));
        params.push(limit);
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_receipts ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
            params,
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
            `SELECT 1 FROM ${this.s}.webhook_outbox WHERE receipt_id = $1 LIMIT 1`,
            [receiptId],
        );
        if (activeOutboxRes.rows[0]) {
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
            `SELECT payload_json, expires_at FROM ${this.s}.webhook_payloads WHERE receipt_id = $1`,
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
        await this.audit(this.pool, "replay", "receipt", original.receiptId, viewer.principal, {
            newReceiptId: replayed.receiptId,
        });
        return replayed;
    }

    // ─── Retention & Metrics ────────────────────────────────────

    async getRetentionPolicy(): Promise<WebhookRetentionPolicy> {
        const res = await this.pool.query(
            `SELECT * FROM ${this.s}.webhook_retention_policy WHERE policy_id = 1`,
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
            `UPDATE ${this.s}.webhook_retention_policy
             SET terminal_receipt_days = $1,
                 replay_window_days = $2,
                 dedupe_retention_days = $3,
                 sweep_batch_size = $4,
                 revision = revision + 1,
                 updated_at = now(),
                 updated_by = $5::jsonb
             WHERE policy_id = 1 AND revision = $6
             RETURNING *`,
            [terminalReceiptDays, replayWindowDays, dedupeRetentionDays, sweepBatchSize, JSON.stringify(viewer.principal), current.revision],
        );
        if (!res.rows[0]) throw createWebhookError("CONFLICT", 409, "Retention policy was modified concurrently.");
        await this.audit(this.pool, "update", "retention_policy", "1", viewer.principal, {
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
        const [statusRes, outboxRes, dlqRes, countsRes, policy] = await Promise.all([
            this.pool.query(`SELECT status, count(*)::int AS cnt FROM ${this.s}.webhook_receipts GROUP BY status`),
            this.pool.query(
                `SELECT
                    count(*) FILTER (WHERE lease_expires_at IS NULL OR lease_expires_at <= now())::int AS pending,
                    count(*) FILTER (WHERE lease_expires_at > now())::int AS leased
                 FROM ${this.s}.webhook_outbox`,
            ),
            this.pool.query(
                `SELECT
                    count(*)::int AS cnt,
                    EXTRACT(EPOCH FROM (now() - min(created_at)))::double precision AS oldest_age
                 FROM ${this.s}.webhook_receipts
                 WHERE status = 'dead_lettered'`,
            ),
            this.pool.query(
                `SELECT
                    (SELECT count(*)::int FROM ${this.s}.webhook_connectors WHERE revoked_at IS NULL AND enabled = TRUE) AS connectors,
                    (SELECT count(*)::int FROM ${this.s}.webhook_bindings WHERE revoked_at IS NULL AND enabled = TRUE) AS bindings,
                    (SELECT count(*)::int FROM ${this.s}.webhook_session_templates WHERE revoked_at IS NULL AND enabled = TRUE) AS templates,
                    (SELECT count(*)::int FROM ${this.s}.signal_endpoints WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS endpoints`,
            ),
            this.getRetentionPolicy(),
        ]);

        const receiptsByStatus: Record<string, number> = {};
        for (const row of statusRes.rows) {
            receiptsByStatus[row.status] = Number(row.cnt) || 0;
        }
        const dlqRow = dlqRes.rows[0] ?? {};
        const cRow = countsRes.rows[0] ?? {};
        return {
            receiptsByStatus,
            outboxPending: Number(outboxRes.rows[0]?.pending) || 0,
            outboxLeased: Number(outboxRes.rows[0]?.leased) || 0,
            deadLetterCount: Number(dlqRow.cnt) || 0,
            oldestDeadLetterAgeSeconds: dlqRow.oldest_age != null ? Math.max(0, Math.round(Number(dlqRow.oldest_age))) : null,
            activeConnectors: Number(cRow.connectors) || 0,
            activeBindings: Number(cRow.bindings) || 0,
            activeTemplates: Number(cRow.templates) || 0,
            activeEndpoints: Number(cRow.endpoints) || 0,
            retentionPolicy: policy,
        };
    }
}
