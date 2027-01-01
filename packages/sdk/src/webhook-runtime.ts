/**
 * Durable webhook ingress & outbox routing runtime (`WebhookRuntime`).
 *
 * Responsibilities:
 * - Authenticate, rate-limit, deduplicate, and normalize generic capability
 *   webhooks (`/hooks/s/:token`) and provider connectors (`/hooks/c/:connectorId`).
 * - Persist durable receipts + bounded sanitized payloads + outbox rows and return
 *   202 immediately without waiting for session creation or LLM execution.
 * - Pump outbox items with leased workers, timeout-safe `Promise.race` (never
 *   emitting unhandled promise rejections), re-authorization on every delivery,
 *   atomic pre-assigned-sessionId coalescing (zero orphaned sessions, zero follower
 *   retry burn), graceful shutdown draining, bounded retention sweeps, and
 *   low-cardinality OpenTelemetry metrics.
 *
 * @module
 */
import crypto from "node:crypto";
import { metrics } from "@opentelemetry/api";
import { performance } from "node:perf_hooks";
import {
    WEBHOOK_DEFAULT_GLOBAL_RATE_PER_MIN,
    WEBHOOK_DEFAULT_LEASE_SECONDS,
    WEBHOOK_DEFAULT_OUTBOX_MAX_DEPTH,
    WEBHOOK_DEFAULT_ROUTE_TIMEOUT_MS,
    WEBHOOK_DEFAULT_SOURCE_IP_RATE_PER_MIN,
    WEBHOOK_MAX_GENERIC_BYTES,
    WEBHOOK_MAX_PROVIDER_BYTES,
    type WebhookBindingRecord,
    type WebhookBindingTestResult,
    type WebhookIngressConfig,
    type WebhookIngressRequest,
    type WebhookIngressResponse,
    type WebhookNormalizedEvent,
    type WebhookPrincipal,
    type WebhookReceiptRecord,
    type WebhookSecretResolver,
    type WebhookSessionTemplateRecord,
    type WebhookViewer,
} from "./webhook-types.js";
import {
    assertJsonContentType,
    assertWebhookTransport,
    computeCoalesceKey,
    createEnvWebhookSecretResolver,
    createWebhookError,
    deterministicSessionIdForReceipt,
    evaluateWebhookFilters,
    getHeaderFirst,
    hashCapabilityToken,
    isValidCapabilityToken,
    normalizeProviderEvent,
    parseWebhookJsonBody,
    renderWebhookPrompt,
    renderWebhookTitle,
    resolveWebhookTransport,
    verifyBasicAuth,
    verifyHmacSha256,
} from "./webhook-validation.js";
import { validateSignalData, validateSignalId, type RaiseSignalOptions, type RaiseSignalReceipt } from "./session-signals.js";
import type { ClaimedOutboxItem, WebhookStore } from "./webhook-store.js";

export interface WebhookRoutingHost {
    /**
     * Authorize that `owner` is permitted to create a session using `template`
     * (agent existence, namespace, package visibility, session-creation policy).
     */
    authorizeTemplate(template: WebhookSessionTemplateRecord, owner: WebhookPrincipal, isAdmin?: boolean): Promise<boolean>;
    /**
     * Authorize that `owner` can write to `sessionId` (owner or shared_write / grant / admin).
     */
    authorizeSessionWrite(sessionId: string, owner: WebhookPrincipal): Promise<boolean>;
    /**
     * Idempotently create a session with the pre-assigned `sessionId` and send its
     * initial kickoff prompt. If `sessionId` already exists (creator retry), ensure
     * the kickoff prompt is enqueued without creating a second session.
     */
    createSessionFromTemplate(args: {
        sessionId: string;
        template: WebhookSessionTemplateRecord;
        owner: WebhookPrincipal;
        isAdmin?: boolean;
        title: string;
        prompt: string;
        receiptId: string;
        deliveryId: string;
    }): Promise<void>;
    /** Raise a typed durable signal into `sessionId`. */
    raiseSignal(sessionId: string, name: string, opts: RaiseSignalOptions): Promise<RaiseSignalReceipt>;
    /** Enqueue a server-owned prompt onto `sessionId`. */
    enqueuePrompt(args: {
        sessionId: string;
        prompt: string;
        owner: WebhookPrincipal;
        receiptId: string;
    }): Promise<void>;
}

const meter = metrics.getMeter("pilotswarm.webhooks");
const ingressCounter = meter.createCounter("pilotswarm.webhook.ingress", {
    description: "Webhook ingress outcomes (bounded labels only).",
});
const routingCounter = meter.createCounter("pilotswarm.webhook.routing", {
    description: "Webhook outbox routing outcomes (bounded labels only).",
});
const routingLatencyMs = meter.createHistogram("pilotswarm.webhook.routing_latency_ms", {
    description: "Webhook outbox routing duration in milliseconds.",
    unit: "ms",
});

function recordMetric(fn: () => void): void {
    try { fn(); } catch {}
}

export class WebhookRuntime {
    private readonly secretResolver: WebhookSecretResolver;
    private readonly workerId: string;
    private readonly maxGenericBytes: number;
    private readonly maxProviderBytes: number;
    private readonly globalRatePerMin: number;
    private readonly sourceIpRatePerMin: number;
    private readonly outboxMaxDepth: number;
    private readonly routeTimeoutMs: number;
    private readonly pollIntervalMs: number;
    private readonly retentionSweepIntervalMs: number;

    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private sweepTimer: ReturnType<typeof setInterval> | null = null;
    private pumping = false;
    private stopping = false;
    private readonly inFlight = new Set<Promise<void>>();

    constructor(
        private readonly store: WebhookStore,
        private readonly host: WebhookRoutingHost,
        private readonly config: WebhookIngressConfig,
    ) {
        this.secretResolver = config.secretResolver ?? createEnvWebhookSecretResolver();
        this.workerId = `whw_${crypto.randomBytes(6).toString("hex")}`;
        this.maxGenericBytes = config.maxGenericBytes ?? WEBHOOK_MAX_GENERIC_BYTES;
        this.maxProviderBytes = config.maxProviderBytes ?? WEBHOOK_MAX_PROVIDER_BYTES;
        this.globalRatePerMin = config.globalRatePerMin ?? WEBHOOK_DEFAULT_GLOBAL_RATE_PER_MIN;
        this.sourceIpRatePerMin = config.sourceIpRatePerMin ?? WEBHOOK_DEFAULT_SOURCE_IP_RATE_PER_MIN;
        this.outboxMaxDepth = config.outboxMaxDepth ?? WEBHOOK_DEFAULT_OUTBOX_MAX_DEPTH;
        this.routeTimeoutMs = config.routeTimeoutMs ?? WEBHOOK_DEFAULT_ROUTE_TIMEOUT_MS;
        this.pollIntervalMs = config.pollIntervalMs ?? 500;
        this.retentionSweepIntervalMs = config.retentionSweepIntervalMs ?? 60_000;
    }

    start(): void {
        if (!this.config.enabled || this.pollTimer) return;
        this.stopping = false;
        this.pollTimer = setInterval(() => {
            void this.pumpOnce().catch(() => {});
        }, this.pollIntervalMs);
        this.pollTimer.unref?.();

        this.sweepTimer = setInterval(() => {
            void this.store.runRetentionSweep().catch(() => {});
        }, this.retentionSweepIntervalMs);
        this.sweepTimer.unref?.();
    }

    async stop(drainTimeoutMs = 10_000): Promise<void> {
        this.stopping = true;
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = null;
        }
        if (this.inFlight.size === 0) return;
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            await Promise.race([
                Promise.allSettled([...this.inFlight]),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, drainTimeoutMs);
                    timer.unref?.();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    // ─── Path 1: Generic Capability Endpoint (`/hooks/s/:token`) ──

    async acceptSignalEndpoint(token: string, req: WebhookIngressRequest): Promise<WebhookIngressResponse> {
        if (!this.config.enabled) {
            return { status: 404, body: { ok: false, error: { code: "WEBHOOKS_DISABLED", message: "Webhook ingress is disabled." } } };
        }
        const transport = resolveWebhookTransport(
            req.headers,
            req.socketRemoteAddress,
            req.socketEncrypted,
            this.config.trustedProxyIps,
        );
        try {
            assertWebhookTransport(transport, { allowLoopbackHttp: this.config.allowLoopbackHttp });
        } catch (err: any) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "https_required" }));
            return { status: err.status ?? 400, body: { ok: false, error: { code: err.code ?? "WEBHOOK_HTTPS_REQUIRED", message: err.message } } };
        }

        // Source-IP and global rate limits before token lookup (uniform behavior).
        if (!(await this.store.checkRateLimit(`ip:${transport.peerAddress}`, this.sourceIpRatePerMin))
            || !(await this.store.checkRateLimit("global", this.globalRatePerMin))) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "rate_limited" }));
            return { status: 429, body: { ok: false, error: { code: "WEBHOOK_RATE_LIMITED", message: "Rate limit exceeded." } } };
        }

        // Uniform 404 for malformed, unknown, revoked, expired, or exhausted capability tokens (no oracle).
        if (!isValidCapabilityToken(token)) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "not_found" }));
            return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } } };
        }
        const endpoint = await this.store.lookupSignalEndpoint(hashCapabilityToken(token));
        if (!endpoint) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "not_found" }));
            return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } } };
        }

        const nowIso = new Date().toISOString();
        const rawIdemKey = getHeaderFirst(req.headers, "idempotency-key")?.trim();

        // Exhausted endpoints without an Idempotency-Key MUST return uniform 404 BEFORE
        // per-endpoint rate-limit or HMAC checks so they are indistinguishable from revoked/unknown tokens.
        if (endpoint.exhausted && !rawIdemKey) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "not_found" }));
            return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } } };
        }

        // Per-endpoint rate limit BEFORE HMAC/body work so floods cannot burn HMAC or write receipts.
        if (!(await this.store.checkRateLimit(`endpoint:${endpoint.endpointId}`, endpoint.rateLimitPerMin))) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "rate_limited" }));
            return { status: 429, body: { ok: false, error: { code: "WEBHOOK_RATE_LIMITED", message: "Rate limit exceeded." } } };
        }

        // Optional HMAC-SHA256 verification over exact raw body bytes.
        // Do not persist DB receipts on unauthenticated failures (metric-only) to bound storage growth.
        if (endpoint.hmacSecretRef) {
            const secret = await this.secretResolver.resolve(endpoint.hmacSecretRef);
            const sig = getHeaderFirst(req.headers, "x-signature-256");
            if (!secret || !verifyHmacSha256(req.rawBody, secret, sig)) {
                recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: endpoint.exhausted ? "not_found" : "auth_failed" }));
                if (endpoint.exhausted) {
                    return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } } };
                }
                return { status: 401, body: { ok: false, error: { code: "WEBHOOK_AUTH_FAILED", message: "Signature verification failed." } } };
            }
        }

        // If the endpoint reached max_uses, still honor authenticated Idempotency-Key network retries
        // with 202 duplicate; otherwise return uniform 404 (preserving no-oracle behavior).
        if (endpoint.exhausted) {
            if (rawIdemKey) {
                let retryKey: string | null = null;
                try {
                    retryKey = validateSignalId(rawIdemKey);
                } catch {
                    retryKey = null;
                }
                if (retryKey) {
                    const firstReceiptId = await this.store.findDelivery(`ep:${endpoint.endpointId}`, retryKey);
                    if (firstReceiptId) {
                        await this.store.createReceipt({
                            sourceKind: "signal_endpoint",
                            endpointId: endpoint.endpointId,
                            sessionId: endpoint.sessionId,
                            deliveryId: retryKey,
                            actionKind: "raise_signal",
                            status: "duplicate",
                            httpStatus: 202,
                            owner: endpoint.createdBy,
                            timeline: [{ status: "duplicate", at: nowIso, detail: `duplicate of ${firstReceiptId}` }],
                        });
                        recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "duplicate" }));
                        return { status: 202, body: { accepted: true, duplicate: true } };
                    }
                }
            }
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "not_found" }));
            return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } } };
        }

        // Content-Type, Content-Encoding, size, and JSON shape validation.
        let payloadData: unknown;
        try {
            assertJsonContentType(req.headers);
            payloadData = parseWebhookJsonBody(req.rawBody, this.maxGenericBytes);
            validateSignalData(payloadData);
        } catch (err: any) {
            const status = err.status ?? 400;
            await this.store.createReceipt({
                sourceKind: "signal_endpoint",
                endpointId: endpoint.endpointId,
                sessionId: endpoint.sessionId,
                status: "rejected",
                httpStatus: status,
                errorCode: err.code ?? "WEBHOOK_INVALID_PAYLOAD",
                errorMessage: err.message,
                owner: endpoint.createdBy,
                timeline: [{ status: "rejected", at: nowIso, detail: err.code ?? "invalid payload" }],
            });
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "invalid_payload" }));
            return { status, body: { ok: false, error: { code: err.code ?? "WEBHOOK_INVALID_PAYLOAD", message: err.message } } };
        }

        // Check target session liveness BEFORE incrementing use_count (terminal/deleted -> 410).
        const target = await this.store.getTargetSessionState(endpoint.sessionId);
        if (!target.exists || target.deleted || ["completed", "failed", "cancelled"].includes(target.state ?? "")) {
            await this.store.createReceipt({
                sourceKind: "signal_endpoint",
                endpointId: endpoint.endpointId,
                sessionId: endpoint.sessionId,
                status: "target_terminal",
                httpStatus: 410,
                errorCode: "SESSION_TERMINAL",
                errorMessage: "Target session is terminal or deleted.",
                owner: endpoint.createdBy,
                timeline: [{ status: "target_terminal", at: nowIso, detail: target.deleted ? "deleted" : (target.state ?? "missing") }],
            });
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "target_terminal" }));
            return { status: 410, body: { ok: false, error: { code: "SESSION_TERMINAL", message: "Target session is no longer active." } } };
        }

        // Optional Idempotency-Key validation (scoped per endpoint so two endpoints never collide).
        let deliveryKey: string | undefined;
        let signalId: string;
        const receiptId = `whr_${crypto.randomBytes(16).toString("hex")}`;
        if (rawIdemKey) {
            try {
                deliveryKey = validateSignalId(rawIdemKey);
            } catch (err: any) {
                return { status: 400, body: { ok: false, error: { code: "INVALID_SIGNAL", message: err.message } } };
            }
            const scoped = `${endpoint.endpointId}:${deliveryKey}`;
            signalId = scoped.length <= 128
                ? scoped
                : `${endpoint.endpointId}:${crypto.createHash("sha256").update(deliveryKey).digest("hex").slice(0, 32)}`;
        } else {
            signalId = crypto.randomUUID();
        }

        // Outbox soft depth guard BEFORE atomic claim+use+receipt transaction so 503 never burns dedupe/use_count.
        if ((await this.store.countOutboxDepth(this.outboxMaxDepth)) >= this.outboxMaxDepth) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "backpressure" }));
            return { status: 503, body: { ok: false, error: { code: "WEBHOOK_OVERLOADED", message: "Webhook outbox is temporarily full." } } };
        }

        const created = await this.store.createReceipt({
            receiptId,
            sourceKind: "signal_endpoint",
            endpointId: endpoint.endpointId,
            sessionId: endpoint.sessionId,
            deliveryId: deliveryKey ?? signalId,
            signalId,
            actionKind: "raise_signal",
            status: "matched",
            httpStatus: 202,
            owner: endpoint.createdBy,
            summary: {
                signalName: endpoint.signalName,
                label: endpoint.label,
                peerAddress: transport.peerAddress,
            },
            timeline: [
                { status: "received", at: nowIso },
                { status: "authenticated", at: nowIso },
                { status: "matched", at: nowIso, detail: `signal '${endpoint.signalName}'` },
            ],
            payloadForOutbox: {
                kind: "signal_endpoint",
                endpointId: endpoint.endpointId,
                sessionId: endpoint.sessionId,
                signalName: endpoint.signalName,
                signalId,
                label: endpoint.label,
                wake: endpoint.wake,
                data: payloadData,
            },
            enqueueOutbox: true,
            ...(deliveryKey ? { deliveryClaims: [{ scopeKey: `ep:${endpoint.endpointId}`, deliveryKey }] } : {}),
            incrementEndpointId: endpoint.endpointId,
        });

        if (created.duplicate) {
            recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "duplicate" }));
            return { status: 202, body: { accepted: true, duplicate: true } };
        }
        if (created.endpointExhausted) {
            return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } } };
        }

        recordMetric(() => ingressCounter.add(1, { kind: "signal_endpoint", outcome: "accepted" }));
        // Never echo payload or session details on generic capability endpoints.
        return { status: 202, body: { accepted: true } };
    }

    // ─── Path 2: Provider Connector (`/hooks/c/:connectorId`) ───

    async acceptConnector(connectorId: string, req: WebhookIngressRequest): Promise<WebhookIngressResponse> {
        if (!this.config.enabled) {
            return { status: 404, body: { ok: false, error: { code: "WEBHOOKS_DISABLED", message: "Webhook ingress is disabled." } } };
        }
        const transport = resolveWebhookTransport(
            req.headers,
            req.socketRemoteAddress,
            req.socketEncrypted,
            this.config.trustedProxyIps,
        );
        try {
            assertWebhookTransport(transport, { allowLoopbackHttp: this.config.allowLoopbackHttp });
        } catch (err: any) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", outcome: "https_required" }));
            return { status: err.status ?? 400, body: { ok: false, error: { code: err.code ?? "WEBHOOK_HTTPS_REQUIRED", message: err.message } } };
        }

        if (!(await this.store.checkRateLimit(`ip:${transport.peerAddress}`, this.sourceIpRatePerMin))
            || !(await this.store.checkRateLimit("global", this.globalRatePerMin))) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", outcome: "rate_limited" }));
            return { status: 429, body: { ok: false, error: { code: "WEBHOOK_RATE_LIMITED", message: "Rate limit exceeded." } } };
        }

        const connector = await this.store.getConnectorById(connectorId);
        if (!connector || connector.revokedAt) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", outcome: "not_found" }));
            return { status: 404, body: { ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Connector not found." } } };
        }

        const nowIso = new Date().toISOString();
        if (!connector.enabled) {
            // Metric-only before authentication so unauthenticated requests to a disabled connector cannot grow DB storage.
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "disabled" }));
            return { status: 403, body: { ok: false, error: { code: "WEBHOOK_CONNECTOR_DISABLED", message: "Connector is disabled." } } };
        }

        // Authenticate exact raw body before JSON parsing (no DB receipt on unauthenticated 401 to bound growth).
        const authed = await this.authenticateConnector(connector.provider, connector.authConfig, req);
        if (!authed) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "auth_failed" }));
            return { status: 401, body: { ok: false, error: { code: "WEBHOOK_AUTH_FAILED", message: "Authentication failed." } } };
        }

        // Per-connector rate limit.
        if (!(await this.store.checkRateLimit(`conn:${connector.connectorId}`, connector.rateLimitPerMin))) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "rate_limited" }));
            return { status: 429, body: { ok: false, error: { code: "WEBHOOK_RATE_LIMITED", message: "Rate limit exceeded." } } };
        }

        // Content-Type, body size, JSON parse & provider normalization.
        let event: WebhookNormalizedEvent;
        try {
            assertJsonContentType(req.headers);
            const parsed = parseWebhookJsonBody(req.rawBody, this.maxProviderBytes);
            event = normalizeProviderEvent(connector.provider, req.headers, parsed, nowIso);
        } catch (err: any) {
            const status = err.status ?? 400;
            await this.store.createReceipt({
                sourceKind: "connector",
                provider: connector.provider,
                connectorId: connector.connectorId,
                status: "rejected",
                httpStatus: status,
                errorCode: err.code ?? "WEBHOOK_INVALID_PAYLOAD",
                errorMessage: err.message,
                owner: connector.createdBy,
                timeline: [
                    { status: "received", at: nowIso },
                    { status: "authenticated", at: nowIso },
                    { status: "rejected", at: nowIso, detail: err.code ?? "normalization failed" },
                ],
            });
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "normalize_failed" }));
            return { status, body: { ok: false, error: { code: err.code ?? "WEBHOOK_INVALID_PAYLOAD", message: err.message } } };
        }

        // Signed GitHub setup ping is acknowledged cleanly without triggering bindings.
        if (connector.provider === "github" && event.eventType === "ping") {
            const rec = await this.store.createReceipt({
                sourceKind: "connector",
                provider: connector.provider,
                connectorId: connector.connectorId,
                deliveryId: event.deliveryId,
                eventType: "ping",
                status: "consumed",
                httpStatus: 202,
                owner: connector.createdBy,
                summary: { repository: event.repository, actor: event.actor },
                timeline: [
                    { status: "received", at: nowIso },
                    { status: "authenticated", at: nowIso },
                    { status: "normalized", at: nowIso },
                    { status: "consumed", at: nowIso, detail: "github ping acknowledged" },
                ],
            });
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: "github", outcome: "ping" }));
            return { status: 202, body: { accepted: true, ping: true, receiptId: rec.receiptId } };
        }

        if (!connector.allowedEvents.includes(event.eventType)
            || (connector.allowedRepositories.length > 0 && (!event.repository || !connector.allowedRepositories.includes(event.repository)))) {
            await this.store.createReceipt({
                sourceKind: "connector",
                provider: connector.provider,
                connectorId: connector.connectorId,
                deliveryId: event.deliveryId,
                eventType: event.eventType,
                status: "unmatched",
                httpStatus: 202,
                owner: connector.createdBy,
                summary: { repository: event.repository, eventType: event.eventType },
                timeline: [
                    { status: "received", at: nowIso },
                    { status: "authenticated", at: nowIso },
                    { status: "normalized", at: nowIso },
                    { status: "unmatched", at: nowIso, detail: "outside connector event/repository scope" },
                ],
            });
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "unmatched" }));
            return { status: 202, body: { accepted: true, matched: 0 } };
        }

        const bindings = await this.store.listActiveBindingsForConnector(connector.connectorId);
        const matchedBindings = bindings.filter((b) => evaluateWebhookFilters(event, b.eventTypes, b.filters).matched);

        if (matchedBindings.length === 0) {
            const rec = await this.store.createReceipt({
                sourceKind: "connector",
                provider: connector.provider,
                connectorId: connector.connectorId,
                deliveryId: event.deliveryId,
                eventType: event.eventType,
                status: "unmatched",
                httpStatus: 202,
                owner: connector.createdBy,
                summary: { repository: event.repository, branch: event.branch, pullRequestNumber: event.pullRequestNumber },
                timeline: [
                    { status: "received", at: nowIso },
                    { status: "authenticated", at: nowIso },
                    { status: "normalized", at: nowIso },
                    { status: "unmatched", at: nowIso, detail: "no binding matched" },
                ],
            });
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "unmatched" }));
            return { status: 202, body: { accepted: true, matched: 0, receiptId: rec.receiptId } };
        }

        // Check outbox capacity BEFORE claiming any delivery tombstone so 503 retries succeed!
        if ((await this.store.countOutboxDepth(this.outboxMaxDepth)) >= this.outboxMaxDepth) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "backpressure" }));
            return { status: 503, body: { ok: false, error: { code: "WEBHOOK_OVERLOADED", message: "Webhook outbox is temporarily full." } } };
        }

        const receiptIds: string[] = [];
        let rateLimitedCount = 0;
        let duplicateCount = 0;

        for (const binding of matchedBindings) {
            // Per-binding rate limit BEFORE atomic claim+receipt so 429 never writes a tombstone!
            const bindingAllowed = await this.store.checkRateLimit(`bind:${binding.bindingId}`, binding.rateLimitPerMin);
            if (!bindingAllowed) {
                rateLimitedCount += 1;
                continue;
            }

            const rid = `whr_${crypto.randomBytes(16).toString("hex")}`;
            const coalesceKey = binding.actionKind === "create_session"
                ? computeCoalesceKey(binding.coalescing?.key, event)
                : null;

            // Atomic per-binding (binding_id + provider_delivery_id) dedupe claim + receipt + payload + outbox!
            // Retrying after a partial failure or 503/429 cleanly processes any uncommitted bindings while
            // already-committed bindings return duplicate without re-executing.
            const created = await this.store.createReceipt({
                receiptId: rid,
                sourceKind: "connector",
                provider: connector.provider,
                connectorId: connector.connectorId,
                bindingId: binding.bindingId,
                deliveryId: event.deliveryId,
                eventType: event.eventType,
                actionKind: binding.actionKind,
                status: "matched",
                httpStatus: 202,
                coalesceKey,
                owner: binding.owner,
                summary: {
                    repository: event.repository,
                    branch: event.branch,
                    pullRequestNumber: event.pullRequestNumber,
                    conclusion: event.conclusion,
                    bindingName: binding.name,
                },
                timeline: [
                    { status: "received", at: nowIso },
                    { status: "authenticated", at: nowIso },
                    { status: "normalized", at: nowIso },
                    { status: "matched", at: nowIso, detail: `binding '${binding.name}' (${binding.actionKind})` },
                ],
                payloadForOutbox: {
                    kind: "connector_binding",
                    connectorId: connector.connectorId,
                    bindingId: binding.bindingId,
                    event,
                    coalesceKey,
                },
                enqueueOutbox: true,
                deliveryClaims: [{ scopeKey: `bind:${binding.bindingId}`, deliveryKey: event.deliveryId }],
            });
            if (created.duplicate) {
                duplicateCount += 1;
            } else {
                receiptIds.push(rid);
            }
        }

        if (rateLimitedCount > 0) {
            // Return 429 whenever any matched binding was rate-limited so the provider retries:
            // already-accepted bindings carry per-binding dedupe tombstones and cleanly dedupe on retry.
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "rate_limited" }));
            return { status: 429, body: { ok: false, error: { code: "WEBHOOK_RATE_LIMITED", message: "Binding rate limit exceeded." }, acceptedReceiptIds: receiptIds } };
        }
        if (receiptIds.length === 0 && duplicateCount > 0) {
            recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "duplicate" }));
            return { status: 202, body: { accepted: true, duplicate: true } };
        }

        recordMetric(() => ingressCounter.add(1, { kind: "connector", provider: connector.provider, outcome: "accepted" }));
        return { status: 202, body: { accepted: true, matched: receiptIds.length, receiptIds } };
    }

    private async authenticateConnector(
        provider: "github" | "ado",
        authConfig: { secretRef?: string; usernameRef?: string; passwordRef?: string },
        req: WebhookIngressRequest,
    ): Promise<boolean> {
        if (provider === "github") {
            if (!authConfig.secretRef) return false;
            const secret = await this.secretResolver.resolve(authConfig.secretRef);
            if (!secret) return false;
            const sig = getHeaderFirst(req.headers, "x-hub-signature-256");
            return verifyHmacSha256(req.rawBody, secret, sig);
        }
        if (!authConfig.usernameRef || !authConfig.passwordRef) return false;
        const [user, pass] = await Promise.all([
            this.secretResolver.resolve(authConfig.usernameRef),
            this.secretResolver.resolve(authConfig.passwordRef),
        ]);
        if (!user || !pass) return false;
        const authHeader = getHeaderFirst(req.headers, "authorization");
        return verifyBasicAuth(authHeader, user, pass);
    }

    // ─── Sanitized Binding Dry-Run Test (No Outbound HTTP / No Session Side Effects) ──

    async testBinding(
        viewer: WebhookViewer,
        bindingId: string,
        samplePayload: unknown,
        sampleHeaders: Record<string, string | string[] | undefined> = {},
    ): Promise<WebhookBindingTestResult> {
        const binding = await this.store.getBindingById(bindingId);
        if (!binding || binding.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Binding '${bindingId}' was not found.`);
        }
        if (!viewer.isAdmin && (binding.owner.provider !== viewer.principal.provider || binding.owner.subject !== viewer.principal.subject)) {
            throw createWebhookError("FORBIDDEN", 403, "Owner or administrator role is required to test this binding.");
        }
        const connector = await this.store.getConnectorById(binding.connectorId);
        if (!connector) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${binding.connectorId}' was not found.`);
        }
        const headers: Record<string, string | string[] | undefined> = { ...sampleHeaders };
        if (connector.provider === "github") {
            if (!getHeaderFirst(headers, "x-github-event")) {
                headers["x-github-event"] = binding.eventTypes[0] ?? "pull_request";
            }
            if (!getHeaderFirst(headers, "x-github-delivery")) {
                headers["x-github-delivery"] = `test-${crypto.randomUUID()}`;
            }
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
                    ? await this.store.getTemplateById(binding.actionConfig.templateId)
                    : null;
                renderedPrompt = renderWebhookPrompt(
                    binding.actionConfig.promptTemplate ?? tpl?.config.promptTemplate,
                    event,
                    { bindingName: binding.name },
                );
                renderedTitle = renderWebhookTitle(
                    binding.actionConfig.titleTemplate,
                    event,
                    `${binding.name}: ${event.eventType}`,
                );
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

    // ─── Outbox Pump & Timeout-Safe Routing ─────────────────────

    async pumpOnce(limit = 10): Promise<number> {
        if (this.stopping || this.pumping) return 0;
        this.pumping = true;
        try {
            const items = await this.store.claimOutbox(this.workerId, limit, WEBHOOK_DEFAULT_LEASE_SECONDS);
            if (items.length === 0) return 0;
            const tasks = items.map((item) => {
                const p = this.processItemWithTimeout(item);
                this.inFlight.add(p);
                p.finally(() => this.inFlight.delete(p));
                return p;
            });
            await Promise.allSettled(tasks);
            return items.length;
        } finally {
            this.pumping = false;
        }
    }

    private async processItemWithTimeout(item: ClaimedOutboxItem): Promise<void> {
        const start = performance.now();
        const ac = new AbortController();
        let timer: ReturnType<typeof setTimeout> | null = null;

        const routePromise = this.routeItem(item, ac.signal);
        // Attach a no-op catch handler BEFORE Promise.race so a late rejection
        // after routeTimeoutMs can NEVER produce an unhandledRejection crash!
        routePromise.catch(() => {});

        const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                ac.abort();
                reject(createWebhookError("WEBHOOK_ROUTE_TIMEOUT", 504, `Webhook route timed out after ${this.routeTimeoutMs}ms.`));
            }, this.routeTimeoutMs);
            timer.unref?.();
        });

        try {
            await Promise.race([routePromise, timeoutPromise]);
            recordMetric(() => routingLatencyMs.record(performance.now() - start, { outcome: "ok" }));
        } catch (err: any) {
            const code = typeof err?.code === "string" ? err.code : "WEBHOOK_ROUTE_ERROR";
            const message = err?.message ? String(err.message) : String(err);
            const terminalStatus = this.classifyTerminalError(code);
            const retryable = terminalStatus === null;
            const finalStatus = await this.store.failOutbox({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                attempts: item.attempts,
                maxAttempts: item.maxAttempts,
                errorCode: code,
                errorMessage: message,
                retryable,
                terminalStatus: terminalStatus ?? undefined,
            }).catch(() => "routing_failed" as const);
            recordMetric(() => {
                routingCounter.add(1, { outcome: finalStatus });
                routingLatencyMs.record(performance.now() - start, { outcome: finalStatus });
            });
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private classifyTerminalError(code: string): "target_terminal" | "disabled" | "rejected" | null {
        if (code === "SESSION_TERMINAL" || code === "NOT_FOUND" || code === "ORCHESTRATION_VERSION_RETIRED") {
            return "target_terminal";
        }
        // A session detached from its ToolsSandbox never accepts work again.
        if (code === "SIGNALS_UNSUPPORTED" || code === "SANDBOX_DETACHED") {
            return "target_terminal";
        }
        if (code === "WEBHOOK_DISABLED" || code === "WEBHOOK_CONNECTOR_DISABLED" || code === "WEBHOOK_BINDING_DISABLED") {
            return "disabled";
        }
        if (code === "FORBIDDEN" || code === "INVALID_SIGNAL" || code === "SIGNAL_TOO_LARGE" || code === "IDENTITY_SESSION_DENIED") {
            return "rejected";
        }
        return null;
    }

    private async routeItem(item: ClaimedOutboxItem, signal: AbortSignal): Promise<void> {
        const guard = () => {
            if (signal.aborted) {
                throw createWebhookError("WEBHOOK_ROUTE_TIMEOUT", 504, "Webhook route timed out.");
            }
        };
        guard();

        const payload = item.payloadJson;
        if (!payload || typeof payload !== "object") {
            throw createWebhookError("WEBHOOK_PAYLOAD_MISSING", 410, "Stored outbox payload is missing.");
        }

        if (payload.kind === "signal_endpoint") {
            await this.routeSignalEndpointItem(item, payload, guard);
            return;
        }
        if (payload.kind === "connector_binding") {
            await this.routeConnectorBindingItem(item, payload, guard);
            return;
        }
        throw createWebhookError("WEBHOOK_INVALID_PAYLOAD", 400, `Unknown outbox payload kind '${String(payload.kind)}'.`);
    }

    private async routeSignalEndpointItem(
        item: ClaimedOutboxItem,
        payload: Record<string, any>,
        guard: () => void,
    ): Promise<void> {
        const sessionId = String(payload.sessionId || "");
        const signalName = String(payload.signalName || "");
        const signalId = String(payload.signalId || crypto.randomUUID());
        const endpointId = String(payload.endpointId || "");
        const label = typeof payload.label === "string" && payload.label ? payload.label : undefined;

        // Re-verify endpoint is still active and its minter still holds write access to the target session!
        const ep = await this.store.getSignalEndpointById(endpointId);
        guard();
        if (!ep || ep.revokedAt || (ep.expiresAt && Date.parse(ep.expiresAt) <= Date.now())) {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "disabled",
                detail: "signal endpoint revoked or expired before routing",
                errorCode: "WEBHOOK_DISABLED",
            });
            recordMetric(() => routingCounter.add(1, { outcome: "disabled" }));
            return;
        }
        const stillAuthorized = await this.host.authorizeSessionWrite(sessionId, ep.createdBy);
        guard();
        if (!stillAuthorized) {
            throw createWebhookError("FORBIDDEN", 403, `Endpoint minter is no longer authorized to write to session ${sessionId.slice(0, 8)}.`);
        }
        await this.store.assertSignalTarget(sessionId, "Webhook signal");
        guard();

        await this.store.transitionReceipt({
            receiptId: item.receiptId,
            status: "routed",
            detail: `raising signal '${signalName}' on session ${sessionId.slice(0, 8)}`,
            sessionId,
            signalId,
        });
        guard();

        await this.host.raiseSignal(sessionId, signalName, {
            signalId,
            data: payload.data,
            wake: payload.wake === true,
            source: {
                kind: "webhook",
                receiptId: item.receiptId,
                actorId: endpointId,
                detail: label ? `${endpointId} (${label})` : endpointId,
            },
        });
        guard();

        await this.store.finishOutboxSuccess({
            outboxId: item.outboxId,
            receiptId: item.receiptId,
            status: "queued",
            detail: `signal '${signalName}' queued on session ${sessionId.slice(0, 8)}`,
            sessionId,
            signalId,
        });
        recordMetric(() => routingCounter.add(1, { outcome: "queued", action: "raise_signal" }));
    }

    private async routeConnectorBindingItem(
        item: ClaimedOutboxItem,
        payload: Record<string, any>,
        guard: () => void,
    ): Promise<void> {
        const connectorId = String(payload.connectorId || "");
        const bindingId = String(payload.bindingId || "");
        const event = payload.event as WebhookNormalizedEvent;
        const coalesceKey = typeof payload.coalesceKey === "string" && payload.coalesceKey ? payload.coalesceKey : null;

        // Re-verify connector and binding state on EVERY delivery (immediate revocation enforcement).
        const [connector, binding] = await Promise.all([
            this.store.getConnectorById(connectorId),
            this.store.getBindingById(bindingId),
        ]);
        guard();

        if (!connector || connector.revokedAt || !connector.enabled) {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "disabled",
                detail: "connector revoked or disabled before routing",
                errorCode: "WEBHOOK_CONNECTOR_DISABLED",
            });
            recordMetric(() => routingCounter.add(1, { outcome: "disabled" }));
            return;
        }
        if (!binding || binding.revokedAt || !binding.enabled) {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "disabled",
                detail: "binding revoked or disabled before routing",
                errorCode: "WEBHOOK_BINDING_DISABLED",
            });
            recordMetric(() => routingCounter.add(1, { outcome: "disabled" }));
            return;
        }
        // Verify admin authority has not been explicitly revoked (demoted to 'user' or forged 'anonymous')
        // while keeping unattended admin-only connectors working overnight/weekends and in direct/no-auth mode.
        const effectiveAdmin = binding.createdByAdmin
            ? await this.store.isBindingAdminAuthorityActive(binding.owner)
            : false;
        guard();

        // Re-enforce current connector subscription & source scope at dispatch (and replay) time!
        if (!connector.allowUserBindings && !effectiveAdmin) {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "disabled",
                detail: "connector no longer allows non-admin bindings",
                errorCode: "WEBHOOK_CONNECTOR_DISABLED",
            });
            recordMetric(() => routingCounter.add(1, { outcome: "disabled" }));
            return;
        }
        if (!connector.allowedEvents.includes(event.eventType)
            || (connector.allowedRepositories.length > 0 && (!event.repository || !connector.allowedRepositories.includes(event.repository)))) {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "disabled",
                detail: "event/repository outside current connector scope",
                errorCode: "WEBHOOK_CONNECTOR_DISABLED",
            });
            recordMetric(() => routingCounter.add(1, { outcome: "disabled" }));
            return;
        }

        if (binding.actionKind === "raise_signal") {
            const targetSessionId = String(binding.actionConfig.targetSessionId || "");
            const signalName = String(binding.actionConfig.signalName || "");
            const allowed = await this.host.authorizeSessionWrite(targetSessionId, binding.owner);
            if (!allowed) {
                throw createWebhookError("FORBIDDEN", 403, `Binding owner is no longer authorized to write to session ${targetSessionId.slice(0, 8)}.`);
            }
            await this.store.assertSignalTarget(targetSessionId, "Webhook signal");
            guard();
            const signalId = `whs_${item.receiptId}`;
            await this.store.transitionReceipt({
                receiptId: item.receiptId,
                status: "routed",
                detail: `raising signal '${signalName}'`,
                sessionId: targetSessionId,
                signalId,
            });
            guard();
            await this.host.raiseSignal(targetSessionId, signalName, {
                signalId,
                data: event as any,
                wake: binding.actionConfig.wake === true,
                source: {
                    kind: "webhook",
                    receiptId: item.receiptId,
                    actorId: binding.bindingId,
                    detail: `${connector.provider} · ${binding.name}`,
                },
            });
            guard();
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "queued",
                detail: `signal '${signalName}' queued`,
                sessionId: targetSessionId,
                signalId,
            });
            recordMetric(() => routingCounter.add(1, { outcome: "queued", action: "raise_signal" }));
            return;
        }

        if (binding.actionKind === "enqueue_prompt") {
            const targetSessionId = String(binding.actionConfig.targetSessionId || "");
            const allowed = await this.host.authorizeSessionWrite(targetSessionId, binding.owner);
            if (!allowed) {
                throw createWebhookError("FORBIDDEN", 403, `Binding owner is no longer authorized to write to session ${targetSessionId.slice(0, 8)}.`);
            }
            await this.store.assertSignalTarget(targetSessionId, "Webhook prompt");
            guard();
            const prompt = renderWebhookPrompt(binding.actionConfig.promptTemplate, event, {
                bindingName: binding.name,
                receiptId: item.receiptId,
            });
            await this.store.transitionReceipt({
                receiptId: item.receiptId,
                status: "routed",
                detail: `enqueueing prompt on session ${targetSessionId.slice(0, 8)}`,
                sessionId: targetSessionId,
            });
            guard();
            await this.host.enqueuePrompt({
                sessionId: targetSessionId,
                prompt,
                owner: binding.owner,
                receiptId: item.receiptId,
            });
            guard();
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "queued",
                detail: `prompt queued on session ${targetSessionId.slice(0, 8)}`,
                sessionId: targetSessionId,
            });
            recordMetric(() => routingCounter.add(1, { outcome: "queued", action: "enqueue_prompt" }));
            return;
        }

        // create_session (with optional atomic pre-assigned-sessionId coalescing)
        const templateId = String(binding.actionConfig.templateId || "");
        const template = await this.store.getTemplateById(templateId);
        guard();
        if (!template || template.revokedAt || !template.enabled) {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "disabled",
                detail: `approved template '${templateId}' is disabled or revoked`,
                errorCode: "WEBHOOK_DISABLED",
            });
            recordMetric(() => routingCounter.add(1, { outcome: "disabled" }));
            return;
        }

        const authorized = await this.host.authorizeTemplate(template, binding.owner, effectiveAdmin);
        if (!authorized) {
            throw createWebhookError("FORBIDDEN", 403, `Binding owner is not authorized to use template '${template.name}'.`);
        }
        guard();

        // Deterministic sessionId derived from receiptId so non-coalesced AND coalesced
        // creator retries ALWAYS reuse the exact same sessionId (idempotent across retries).
        let targetSessionId: string = deterministicSessionIdForReceipt(item.receiptId);
        let isCoalescedFollower = false;

        if (coalesceKey && binding.coalescing) {
            const claim = await this.store.claimCoalescing(
                binding.bindingId,
                coalesceKey,
                item.receiptId,
                targetSessionId,
            );
            guard();
            if (claim.outcome === "wait_creator") {
                // Zero-burn deferral: wait for active creator to finish without burning a retry attempt!
                await this.store.deferOutboxNoBurn(item.outboxId, 2, `waiting for coalesced creator ${claim.creatorReceiptId}`);
                recordMetric(() => routingCounter.add(1, { outcome: "deferred_coalesce" }));
                return;
            }
            if (claim.outcome === "creator_done") {
                // Creator retry after markCoalescingReady succeeded: finish receipt cleanly, never self-follow!
                await this.store.finishOutboxSuccess({
                    outboxId: item.outboxId,
                    receiptId: item.receiptId,
                    status: "queued",
                    detail: `creator session ${claim.sessionId.slice(0, 8)} already ready`,
                    sessionId: claim.sessionId,
                });
                recordMetric(() => routingCounter.add(1, { outcome: "queued", action: "create_session" }));
                return;
            }
            targetSessionId = claim.sessionId;
            isCoalescedFollower = claim.outcome === "ready";
        }

        if (isCoalescedFollower && binding.coalescing) {
            await this.routeCoalescedFollower(item, binding, event, targetSessionId, guard);
            return;
        }

        // Enforce optional maxConcurrentSessions policy on fresh session creation,
        // exempting our own reserved deterministic targetSessionId so creator retries never self-block!
        if (template.config.maxConcurrentSessions) {
            const liveCount = await this.store.countLiveSessionsForBinding(binding.bindingId, targetSessionId);
            if (liveCount >= template.config.maxConcurrentSessions) {
                throw createWebhookError(
                    "WEBHOOK_CONCURRENCY_LIMIT",
                    429,
                    `Binding concurrency limit (${template.config.maxConcurrentSessions}) reached.`,
                );
            }
        }

        const title = renderWebhookTitle(
            binding.actionConfig.titleTemplate,
            event,
            `${binding.name}: ${event.repository ?? event.eventType}${event.pullRequestNumber ? ` #${event.pullRequestNumber}` : ""}`,
        );
        const prompt = renderWebhookPrompt(
            binding.actionConfig.promptTemplate ?? template.config.promptTemplate,
            event,
            { bindingName: binding.name, receiptId: item.receiptId },
        );

        await this.store.transitionReceipt({
            receiptId: item.receiptId,
            status: "routed",
            detail: `creating session ${targetSessionId.slice(0, 8)} from template '${template.name}'`,
            sessionId: targetSessionId,
        });
        guard();

        await this.host.createSessionFromTemplate({
            sessionId: targetSessionId,
            template,
            owner: binding.owner,
            isAdmin: effectiveAdmin,
            title,
            prompt,
            receiptId: item.receiptId,
            deliveryId: event.deliveryId,
        });
        guard();

        if (coalesceKey && binding.coalescing) {
            await this.store.markCoalescingReady(binding.bindingId, coalesceKey, item.receiptId, targetSessionId);
        }

        await this.store.finishOutboxSuccess({
            outboxId: item.outboxId,
            receiptId: item.receiptId,
            status: "queued",
            detail: `created session ${targetSessionId.slice(0, 8)} and queued kickoff prompt`,
            sessionId: targetSessionId,
        });
        recordMetric(() => routingCounter.add(1, { outcome: "queued", action: "create_session" }));
    }

    private async routeCoalescedFollower(
        item: ClaimedOutboxItem,
        binding: WebhookBindingRecord,
        event: WebhookNormalizedEvent,
        targetSessionId: string,
        guard: () => void,
    ): Promise<void> {
        const policy = binding.coalescing!;
        if (policy.onMatch === "noop") {
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "consumed",
                detail: `coalesced into session ${targetSessionId.slice(0, 8)} (noop)`,
                sessionId: targetSessionId,
            });
            recordMetric(() => routingCounter.add(1, { outcome: "coalesced_noop" }));
            return;
        }
        const allowed = await this.host.authorizeSessionWrite(targetSessionId, binding.owner);
        if (!allowed) {
            throw createWebhookError("FORBIDDEN", 403, `Binding owner is not authorized to write to coalesced session ${targetSessionId.slice(0, 8)}.`);
        }
        await this.store.assertSignalTarget(targetSessionId, "Webhook update");
        guard();

        if (policy.onMatch === "raise_signal") {
            const signalName = policy.signalName ?? "webhook_update";
            const signalId = `whs_${item.receiptId}`;
            await this.store.transitionReceipt({
                receiptId: item.receiptId,
                status: "routed",
                detail: `coalesced -> raising signal '${signalName}' on session ${targetSessionId.slice(0, 8)}`,
                sessionId: targetSessionId,
                signalId,
            });
            guard();
            await this.host.raiseSignal(targetSessionId, signalName, {
                signalId,
                data: event as any,
                wake: policy.wake === true,
                source: {
                    kind: "webhook",
                    receiptId: item.receiptId,
                    actorId: binding.bindingId,
                    detail: `coalesced · ${binding.name}`,
                },
            });
            guard();
            await this.store.finishOutboxSuccess({
                outboxId: item.outboxId,
                receiptId: item.receiptId,
                status: "queued",
                detail: `coalesced signal '${signalName}' queued on session ${targetSessionId.slice(0, 8)}`,
                sessionId: targetSessionId,
                signalId,
            });
            recordMetric(() => routingCounter.add(1, { outcome: "coalesced_signal" }));
            return;
        }

        // enqueue_prompt
        const prompt = renderWebhookPrompt(policy.promptTemplate ?? binding.actionConfig.promptTemplate, event, {
            bindingName: binding.name,
            receiptId: item.receiptId,
        });
        await this.store.transitionReceipt({
            receiptId: item.receiptId,
            status: "routed",
            detail: `coalesced -> enqueueing prompt on session ${targetSessionId.slice(0, 8)}`,
            sessionId: targetSessionId,
        });
        guard();
        await this.host.enqueuePrompt({
            sessionId: targetSessionId,
            prompt,
            owner: binding.owner,
            receiptId: item.receiptId,
        });
        guard();
        await this.store.finishOutboxSuccess({
            outboxId: item.outboxId,
            receiptId: item.receiptId,
            status: "queued",
            detail: `coalesced prompt queued on session ${targetSessionId.slice(0, 8)}`,
            sessionId: targetSessionId,
        });
        recordMetric(() => routingCounter.add(1, { outcome: "coalesced_prompt" }));
    }
}
