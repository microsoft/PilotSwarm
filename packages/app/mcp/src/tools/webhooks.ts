import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sessionIdShape } from "../session-id.js";
import type { ServerContext } from "../context.js";
import { jsonResult, withToolErrors } from "../util/respond.js";

/**
 * Durable signal endpoints & webhook control-plane MCP tools.
 *
 * Non-admin tools cover session signal endpoints, user-owned bindings, receipts,
 * confirmed replay, and metrics. Admin-only mutations (connectors, approved
 * templates, retention policy) are registered ONLY when `ctx.admin` is true,
 * honoring PilotSwarm's MCP capability-gating invariant.
 *
 * Never mutates stored user roles in the database.
 */
export function registerWebhookTools(server: McpServer, ctx: ServerContext) {
    const directViewer = () => ctx.webMode
        ? undefined
        : { principal: { provider: "local", subject: "default" }, isAdmin: Boolean(ctx.admin) };

    const withViewer = (extra: Record<string, unknown> = {}) => {
        const viewer = directViewer();
        return viewer ? { ...extra, viewer } : extra;
    };

    // ── Signal Capability Endpoints ────────────────────────────────────

    server.registerTool(
        "create_signal_endpoint",
        {
            title: "Create Signal Webhook Endpoint",
            description:
                "Mint a revocable capability webhook URL bound to one signal name on a session. "
                + "The raw token/URL is returned once and never stored in plaintext.",
            inputSchema: {
                session_id: sessionIdShape().describe("Target session id"),
                signal_name: z.string().min(1).max(64).describe("Signal name matching /^[a-z0-9_-]{1,64}$/"),
                label: z.string().max(160).optional().describe("Human-readable label"),
                hmac_secret_ref: z.string().max(64).optional().describe("Optional admin-only HMAC secret reference name"),
                wake: z.boolean().optional().describe("Wake the session on delivery even without an active wait (default false)"),
                expires_in_seconds: z.number().int().min(60).max(90 * 86400).optional().describe("Expiry in seconds (default 30d, max 90d)"),
                max_uses: z.number().int().min(1).max(1_000_000).optional().describe("Optional max accepted deliveries"),
                rate_limit_per_min: z.number().int().min(1).max(600).optional().describe("Per-endpoint rate limit per minute"),
            },
        },
        withToolErrors(async (args) => {
            const minted = await (ctx.mgmt as any).createSignalEndpoint(args.session_id, args.signal_name, withViewer({
                ...(args.label !== undefined ? { label: args.label } : {}),
                ...(args.hmac_secret_ref !== undefined ? { hmacSecretRef: args.hmac_secret_ref } : {}),
                ...(args.wake !== undefined ? { wake: args.wake } : {}),
                ...(args.expires_in_seconds !== undefined ? { expiresInSeconds: args.expires_in_seconds } : {}),
                ...(args.max_uses !== undefined ? { maxUses: args.max_uses } : {}),
                ...(args.rate_limit_per_min !== undefined ? { rateLimitPerMin: args.rate_limit_per_min } : {}),
            }));
            return jsonResult(minted);
        }),
    );

    server.registerTool(
        "list_signal_endpoints",
        {
            title: "List Signal Webhook Endpoints",
            description: "List signal webhook endpoint metadata for a session (never returns raw tokens).",
            inputSchema: {
                session_id: sessionIdShape().describe("Session id"),
            },
        },
        withToolErrors(async ({ session_id }) => {
            const endpoints = await (ctx.mgmt as any).listSignalEndpoints(session_id);
            return jsonResult({ session_id, count: endpoints.length, endpoints });
        }),
    );

    server.registerTool(
        "revoke_signal_endpoint",
        {
            title: "Revoke Signal Webhook Endpoint",
            description: "Immediately revoke a signal webhook capability endpoint (owner or admin).",
            inputSchema: {
                endpoint_id: z.string().min(1).describe("Endpoint id (sgep_...)"),
            },
        },
        withToolErrors(async ({ endpoint_id }) => {
            const revoked = await (ctx.mgmt as any).revokeSignalEndpoint(endpoint_id, withViewer());
            return jsonResult(revoked);
        }),
    );

    // ── Read Connectors & Templates (Visible to All Authenticated Callers) ──

    server.registerTool(
        "list_webhook_connectors",
        {
            title: "List Webhook Connectors",
            description: "List GitHub and Azure DevOps webhook connectors (admins see all; non-admins see enabled active connectors).",
            inputSchema: {},
        },
        withToolErrors(async () => {
            const connectors = await (ctx.mgmt as any).listWebhookConnectors(withViewer());
            return jsonResult({ count: connectors.length, connectors });
        }),
    );

    server.registerTool(
        "list_webhook_templates",
        {
            title: "List Webhook Session Templates",
            description: "List approved webhook session templates.",
            inputSchema: {},
        },
        withToolErrors(async () => {
            const templates = await (ctx.mgmt as any).listWebhookSessionTemplates(withViewer());
            return jsonResult({ count: templates.length, templates });
        }),
    );

    // ── Bindings (Owner or Admin) ──────────────────────────────────────

    server.registerTool(
        "list_webhook_bindings",
        {
            title: "List Webhook Bindings",
            description: "List webhook event bindings (owner-scoped; admins see all).",
            inputSchema: {
                connector_id: z.string().optional().describe("Optional filter by connector id"),
            },
        },
        withToolErrors(async ({ connector_id }) => {
            const bindings = await (ctx.mgmt as any).listWebhookBindings(withViewer(connector_id ? { connectorId: connector_id } : {}));
            return jsonResult({ count: bindings.length, bindings });
        }),
    );

    server.registerTool(
        "manage_webhook_binding",
        {
            title: "Manage Webhook Binding",
            description: "Create, update, or revoke a trusted webhook event binding.",
            inputSchema: {
                action: z.enum(["create", "update", "revoke"]),
                binding_id: z.string().optional().describe("Required for update and revoke"),
                connector_id: z.string().optional().describe("Required for create"),
                name: z.string().optional(),
                enabled: z.boolean().optional(),
                event_types: z.array(z.string()).optional(),
                filters: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
                action_kind: z.enum(["create_session", "raise_signal", "enqueue_prompt"]).optional(),
                action_config: z.record(z.string(), z.any()).optional(),
                coalescing: z.record(z.string(), z.any()).nullable().optional(),
                rate_limit_per_min: z.number().int().min(1).max(600).optional(),
                expected_revision: z.number().int().min(1).optional(),
            },
        },
        withToolErrors(async (args) => {
            if (args.action === "create") {
                const created = await (ctx.mgmt as any).createWebhookBinding({
                    connectorId: args.connector_id,
                    name: args.name,
                    enabled: args.enabled,
                    eventTypes: args.event_types,
                    filters: args.filters,
                    actionKind: args.action_kind,
                    actionConfig: args.action_config,
                    coalescing: args.coalescing,
                    rateLimitPerMin: args.rate_limit_per_min,
                }, withViewer());
                return jsonResult(created);
            }
            if (args.action === "update") {
                const updated = await (ctx.mgmt as any).updateWebhookBinding(args.binding_id, {
                    ...(args.name !== undefined ? { name: args.name } : {}),
                    ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
                    ...(args.event_types !== undefined ? { eventTypes: args.event_types } : {}),
                    ...(args.filters !== undefined ? { filters: args.filters } : {}),
                    ...(args.action_config !== undefined ? { actionConfig: args.action_config } : {}),
                    ...(args.coalescing !== undefined ? { coalescing: args.coalescing } : {}),
                    ...(args.rate_limit_per_min !== undefined ? { rateLimitPerMin: args.rate_limit_per_min } : {}),
                    ...(args.expected_revision !== undefined ? { expectedRevision: args.expected_revision } : {}),
                }, withViewer());
                return jsonResult(updated);
            }
            const revoked = await (ctx.mgmt as any).revokeWebhookBinding(args.binding_id, withViewer());
            return jsonResult(revoked);
        }),
    );

    server.registerTool(
        "test_webhook_binding",
        {
            title: "Test Webhook Binding",
            description: "Dry-run normalize and match a sample provider payload against a binding without side effects.",
            inputSchema: {
                binding_id: z.string().min(1),
                sample_payload: z.record(z.string(), z.any()),
                sample_headers: z.record(z.string(), z.string()).optional(),
            },
        },
        withToolErrors(async ({ binding_id, sample_payload, sample_headers }) => {
            const res = await (ctx.mgmt as any).testWebhookBinding(binding_id, sample_payload, withViewer(
                sample_headers ? { sampleHeaders: sample_headers } : {},
            ));
            return jsonResult(res);
        }),
    );

    // ── Receipts, Replay & Metrics ─────────────────────────────────────

    server.registerTool(
        "list_webhook_receipts",
        {
            title: "List Webhook Receipts",
            description: "List redacted webhook delivery receipts (owner-scoped; admins see all).",
            inputSchema: {
                status: z.string().optional(),
                connector_id: z.string().optional(),
                binding_id: z.string().optional(),
                endpoint_id: z.string().optional(),
                session_id: z.string().optional(),
                limit: z.number().int().min(1).max(200).optional(),
            },
        },
        withToolErrors(async (args) => {
            const receipts = await (ctx.mgmt as any).listWebhookReceipts({
                ...(args.status ? { status: args.status } : {}),
                ...(args.connector_id ? { connectorId: args.connector_id } : {}),
                ...(args.binding_id ? { bindingId: args.binding_id } : {}),
                ...(args.endpoint_id ? { endpointId: args.endpoint_id } : {}),
                ...(args.session_id ? { sessionId: args.session_id } : {}),
                ...(args.limit ? { limit: args.limit } : {}),
            }, withViewer());
            return jsonResult({ count: receipts.length, receipts });
        }),
    );

    server.registerTool(
        "get_webhook_receipt",
        {
            title: "Get Webhook Receipt",
            description: "Read one redacted webhook delivery receipt and its full timeline.",
            inputSchema: {
                receipt_id: z.string().min(1),
            },
        },
        withToolErrors(async ({ receipt_id }) => {
            const receipt = await (ctx.mgmt as any).getWebhookReceipt(receipt_id, withViewer());
            return jsonResult(receipt);
        }),
    );

    server.registerTool(
        "replay_webhook_receipt",
        {
            title: "Replay Webhook Receipt",
            description: "Explicitly replay an eligible webhook receipt (requires confirm: true).",
            inputSchema: {
                receipt_id: z.string().min(1),
                confirm: z.boolean().describe("Must be true to confirm replay"),
            },
        },
        withToolErrors(async ({ receipt_id, confirm }) => {
            const replayed = await (ctx.mgmt as any).replayWebhookReceipt(receipt_id, withViewer({ confirm }));
            return jsonResult(replayed);
        }),
    );

    // ── Admin-Only Operations & Mutations ──────────────────────────────

    if (ctx.admin) {
        server.registerTool(
            "get_webhook_metrics",
            {
                title: "Get Webhook Metrics [admin]",
                description: "Read bounded fleet webhook ingress, outbox, dead-letter, and retention metrics. [admin]",
                inputSchema: {},
            },
            withToolErrors(async () => {
                const metrics = await (ctx.mgmt as any).getWebhookMetrics();
                return jsonResult(metrics);
            }),
        );

        server.registerTool(
            "manage_webhook_connector",
            {
                title: "Manage Webhook Connector [admin]",
                description: "Create, update (including secret-ref rotation), or revoke a GitHub or Azure DevOps connector. [admin]",
                inputSchema: {
                    action: z.enum(["create", "update", "revoke"]),
                    connector_id: z.string().optional(),
                    provider: z.enum(["github", "ado"]).optional(),
                    name: z.string().optional(),
                    enabled: z.boolean().optional(),
                    auth_config: z.record(z.string(), z.string()).optional(),
                    allowed_events: z.array(z.string()).optional(),
                    allow_user_bindings: z.boolean().optional(),
                    allowed_repositories: z.array(z.string()).optional(),
                    rate_limit_per_min: z.number().int().min(1).max(600).optional(),
                    expected_revision: z.number().int().min(1).optional(),
                },
            },
            withToolErrors(async (args) => {
                if (args.action === "create") {
                    return jsonResult(await (ctx.mgmt as any).createWebhookConnector({
                        provider: args.provider,
                        name: args.name,
                        enabled: args.enabled,
                        authConfig: args.auth_config,
                        allowedEvents: args.allowed_events,
                        allowUserBindings: args.allow_user_bindings,
                        allowedRepositories: args.allowed_repositories,
                        rateLimitPerMin: args.rate_limit_per_min,
                    }, withViewer()));
                }
                if (args.action === "update") {
                    return jsonResult(await (ctx.mgmt as any).updateWebhookConnector(args.connector_id, {
                        ...(args.name !== undefined ? { name: args.name } : {}),
                        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
                        ...(args.auth_config !== undefined ? { authConfig: args.auth_config } : {}),
                        ...(args.allowed_events !== undefined ? { allowedEvents: args.allowed_events } : {}),
                        ...(args.allow_user_bindings !== undefined ? { allowUserBindings: args.allow_user_bindings } : {}),
                        ...(args.allowed_repositories !== undefined ? { allowedRepositories: args.allowed_repositories } : {}),
                        ...(args.rate_limit_per_min !== undefined ? { rateLimitPerMin: args.rate_limit_per_min } : {}),
                        ...(args.expected_revision !== undefined ? { expectedRevision: args.expected_revision } : {}),
                    }, withViewer()));
                }
                return jsonResult(await (ctx.mgmt as any).revokeWebhookConnector(args.connector_id, withViewer()));
            }),
        );

        server.registerTool(
            "manage_webhook_template",
            {
                title: "Manage Webhook Session Template [admin]",
                description: "Create, update, or revoke an approved webhook session template. [admin]",
                inputSchema: {
                    action: z.enum(["create", "update", "revoke"]),
                    template_id: z.string().optional(),
                    name: z.string().optional(),
                    enabled: z.boolean().optional(),
                    config: z.record(z.string(), z.any()).optional(),
                    expected_revision: z.number().int().min(1).optional(),
                },
            },
            withToolErrors(async (args) => {
                if (args.action === "create") {
                    return jsonResult(await (ctx.mgmt as any).createWebhookSessionTemplate({
                        name: args.name,
                        enabled: args.enabled,
                        config: args.config,
                    }, withViewer()));
                }
                if (args.action === "update") {
                    return jsonResult(await (ctx.mgmt as any).updateWebhookSessionTemplate(args.template_id, {
                        ...(args.name !== undefined ? { name: args.name } : {}),
                        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
                        ...(args.config !== undefined ? { config: args.config } : {}),
                        ...(args.expected_revision !== undefined ? { expectedRevision: args.expected_revision } : {}),
                    }, withViewer()));
                }
                return jsonResult(await (ctx.mgmt as any).revokeWebhookSessionTemplate(args.template_id, withViewer()));
            }),
        );

        server.registerTool(
            "update_webhook_retention_policy",
            {
                title: "Update Webhook Retention Policy [admin]",
                description: "Update webhook receipt/replay/dedupe retention days and sweep batch size with revision guard. [admin]",
                inputSchema: {
                    terminal_receipt_days: z.number().int().min(1).max(365).optional(),
                    replay_window_days: z.number().int().min(1).max(365).optional(),
                    dedupe_retention_days: z.number().int().min(1).max(3650).optional(),
                    sweep_batch_size: z.number().int().min(10).max(5000).optional(),
                    expected_revision: z.number().int().min(1).optional(),
                },
            },
            withToolErrors(async (args) => {
                return jsonResult(await (ctx.mgmt as any).updateWebhookRetentionPolicy({
                    ...(args.terminal_receipt_days !== undefined ? { terminalReceiptDays: args.terminal_receipt_days } : {}),
                    ...(args.replay_window_days !== undefined ? { replayWindowDays: args.replay_window_days } : {}),
                    ...(args.dedupe_retention_days !== undefined ? { dedupeRetentionDays: args.dedupe_retention_days } : {}),
                    ...(args.sweep_batch_size !== undefined ? { sweepBatchSize: args.sweep_batch_size } : {}),
                    ...(args.expected_revision !== undefined ? { expectedRevision: args.expected_revision } : {}),
                }, withViewer()));
            }),
        );
    }
}
