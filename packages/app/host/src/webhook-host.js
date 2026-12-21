/**
 * Host-layer bridge between `WebhookRuntime` and `NodeSdkTransport`.
 *
 * Keeps all host/portal policy inside the public `NodeSdkTransport` +
 * `PilotSwarmClient` + `PilotSwarmManagementClient` boundary (no private
 * underscore method calls, supports both `app` and authorized `package` agent
 * templates, and creates sessions idempotently using the pre-assigned
 * `sessionId` from `webhook_coalescing`).
 *
 * @module
 */
import { assertWebhookBindPolicy } from "pilotswarm-sdk";

function parseBooleanEnv(value) {
    return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function parseTrustedProxies(raw) {
    return String(raw ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

export function readWebhookIngressConfig(env = process.env) {
    const enabled = parseBooleanEnv(env.PILOTSWARM_WEBHOOKS_ENABLED);
    const publicOrigin = String(env.PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN ?? "").trim() || null;
    const allowLoopbackHttp = parseBooleanEnv(env.PILOTSWARM_WEBHOOK_ALLOW_LOOPBACK_HTTP);
    const trustedProxyIps = parseTrustedProxies(env.PILOTSWARM_WEBHOOK_TRUSTED_PROXIES);
    const maxGenericBytes = Number.parseInt(env.PILOTSWARM_WEBHOOK_MAX_GENERIC_BYTES ?? "", 10);
    const maxProviderBytes = Number.parseInt(env.PILOTSWARM_WEBHOOK_MAX_PROVIDER_BYTES ?? "", 10);
    const globalRatePerMin = Number.parseInt(env.PILOTSWARM_WEBHOOK_GLOBAL_RATE_PER_MIN ?? "", 10);
    const sourceIpRatePerMin = Number.parseInt(env.PILOTSWARM_WEBHOOK_SOURCE_IP_RATE_PER_MIN ?? "", 10);
    const outboxMaxDepth = Number.parseInt(env.PILOTSWARM_WEBHOOK_OUTBOX_MAX_DEPTH ?? "", 10);
    const routeTimeoutMs = Number.parseInt(env.PILOTSWARM_WEBHOOK_ROUTE_TIMEOUT_MS ?? "", 10);

    return {
        enabled,
        publicOrigin,
        allowLoopbackHttp,
        trustedProxyIps,
        ...(Number.isFinite(maxGenericBytes) && maxGenericBytes > 0 ? { maxGenericBytes } : {}),
        ...(Number.isFinite(maxProviderBytes) && maxProviderBytes > 0 ? { maxProviderBytes } : {}),
        ...(Number.isFinite(globalRatePerMin) && globalRatePerMin > 0 ? { globalRatePerMin } : {}),
        ...(Number.isFinite(sourceIpRatePerMin) && sourceIpRatePerMin > 0 ? { sourceIpRatePerMin } : {}),
        ...(Number.isFinite(outboxMaxDepth) && outboxMaxDepth > 0 ? { outboxMaxDepth } : {}),
        ...(Number.isFinite(routeTimeoutMs) && routeTimeoutMs > 0 ? { routeTimeoutMs } : {}),
    };
}

export function createHostWebhookRuntime(transport, opts = {}) {
    const config = opts.config ?? readWebhookIngressConfig(opts.env ?? process.env);
    assertWebhookBindPolicy({
        enabled: config.enabled,
        host: opts.host ?? process.env.PORTAL_HOST ?? null,
        publicOrigin: config.publicOrigin,
        allowLoopbackHttp: config.allowLoopbackHttp,
    });

    const routingHost = {
        async authorizeTemplate(template, owner, isAdmin = false) {
            const cfg = template?.config;
            if (!cfg?.agentName) return false;
            const creatable = typeof transport.listCreatableAgents === "function"
                ? await transport.listCreatableAgents(owner, Boolean(isAdmin))
                : [];
            const match = creatable.find((a) => {
                if (cfg.namespace === "package") {
                    return a?.source === "package"
                        && a?.name === cfg.agentName
                        && (!cfg.packageName || a?.packageName === cfg.packageName);
                }
                return a?.source !== "package" && a?.name === cfg.agentName;
            });
            return Boolean(match);
        },

        async authorizeSessionWrite(sessionId, owner) {
            const session = await transport.mgmt.getSession(sessionId).catch(() => null);
            if (!session || session.isSystem || session.sessionKind === "workflow") return false;
            // Canonical root-resolved access check (visibility, owner, shares, and soft-deleted
            // root checks all live at the root session — never trust child visibility directly).
            if (typeof transport.mgmt.getSessionAccess === "function") {
                const snap = await transport.mgmt.getSessionAccess(sessionId, owner).catch(() => null);
                if (!snap || snap.isSystem) return false;
                if (!snap.owner && owner?.provider === "session" && owner?.subject === sessionId) {
                    return true;
                }
                return Boolean(snap.viewerIsOwner || snap.viewerShareAccess === "write" || snap.visibility === "shared_write");
            }
            if (!session.owner && owner?.provider === "session" && owner?.subject === sessionId) {
                return true;
            }
            if (session.owner && session.owner.provider === owner.provider && session.owner.subject === owner.subject) {
                return true;
            }
            return session.visibility === "shared_write";
        },

        async createSessionFromTemplate({ sessionId, template, owner, isAdmin = false, title, prompt, receiptId }) {
            const cfg = template.config;
            const existing = await transport.mgmt.getSession(sessionId).catch(() => null);
            if (!existing) {
                // Use transport.createSessionForAgent so package agents are authorized and
                // added to the client's allowlist even on a cold host, while honoring the
                // pre-assigned deterministic `sessionId`.
                await transport.createSessionForAgent(cfg.agentName, {
                    sessionId,
                    ...(cfg.model ? { model: cfg.model } : {}),
                    ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
                    ...(cfg.contextTier ? { contextTier: cfg.contextTier } : {}),
                    ...(cfg.visibility ? { visibility: cfg.visibility } : {}),
                    ...(cfg.workspace ? { workspace: cfg.workspace } : {}),
                    ...(Array.isArray(cfg.allowedTools) && cfg.allowedTools.length > 0 ? { toolNames: cfg.allowedTools } : {}),
                    title,
                    owner: {
                        provider: owner.provider,
                        subject: owner.subject,
                        ...(owner.displayName ? { displayName: owner.displayName } : {}),
                        ...(owner.email ? { email: owner.email } : {}),
                    },
                    isAdmin: Boolean(isAdmin),
                });
            }
            // Idempotent kickoff send (deduplicated by clientMessageIds = [`webhook:${receiptId}`] in drain).
            const handle = await transport.client.resumeSession(sessionId);
            await handle.send(prompt, {
                clientMessageIds: [`webhook:${receiptId}`],
                sender: { kind: "system", display: "Webhook event" },
            });
        },

        async raiseSignal(sessionId, name, signalOpts) {
            return transport.mgmt.raiseSignal(sessionId, name, signalOpts);
        },

        async enqueuePrompt({ sessionId, prompt, receiptId }) {
            const handle = await transport.client.resumeSession(sessionId);
            await handle.send(prompt, {
                clientMessageIds: [`webhook:${receiptId}`],
                sender: { kind: "system", display: "Webhook event" },
            });
        },
    };

    return {
        config,
        runtime: transport.mgmt.createWebhookRuntime(routingHost, config),
    };
}
