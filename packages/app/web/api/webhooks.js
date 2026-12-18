/**
 * Public webhook ingress router (`/hooks/s/:token` and `/hooks/c/:connectorId`).
 *
 * Mounted OUTSIDE Entra/portal auth and BEFORE compression, CORS, and JSON body
 * parsers so cryptographic signatures (HMAC-SHA256) are verified over the exact
 * raw request bytes and route-scoped byte caps are enforced cleanly.
 *
 * Uses the exact same `resolveWebhookTransport` + `assertWebhookTransport` helpers
 * from `pilotswarm-sdk` so pre-body and post-body proxy/loopback checks never diverge.
 *
 * @module
 */
import express from "express";
import {
    WEBHOOK_MAX_GENERIC_BYTES,
    WEBHOOK_MAX_PROVIDER_BYTES,
    assertWebhookTransport,
    resolveWebhookTransport,
} from "pilotswarm-sdk";

function sendGenericError(res, status, code, message) {
    res.status(status).json({ ok: false, error: { code, message } });
}

export function createWebhookRouter({ getWebhookRuntime, getWebhookConfig }) {
    const router = express.Router();

    function preflight(maxBytes) {
        const rawParser = express.raw({
            type: () => true,
            limit: maxBytes,
            inflate: false,
        });

        return (req, res, next) => {
            const cfg = getWebhookConfig?.() ?? { enabled: false };
            if (!cfg.enabled) {
                sendGenericError(res, 404, "WEBHOOKS_DISABLED", "Webhook ingress is disabled.");
                return;
            }
            const transport = resolveWebhookTransport(
                req.headers,
                req.socket?.remoteAddress,
                Boolean(req.socket?.encrypted),
                cfg.trustedProxyIps ?? [],
            );
            try {
                assertWebhookTransport(transport, { allowLoopbackHttp: cfg.allowLoopbackHttp === true });
            } catch (err) {
                sendGenericError(res, err?.status || 400, err?.code || "WEBHOOK_HTTPS_REQUIRED", err?.message || "HTTPS is required.");
                return;
            }
            rawParser(req, res, (err) => {
                if (err) {
                    if (err.type === "entity.too.large" || err.status === 413) {
                        sendGenericError(res, 413, "WEBHOOK_PAYLOAD_TOO_LARGE", `Webhook body exceeds maximum size of ${maxBytes} bytes.`);
                        return;
                    }
                    if (err.type === "encoding.unsupported" || err.status === 415) {
                        sendGenericError(res, 415, "WEBHOOK_CONTENT_ENCODING", "Compressed webhook request bodies are not supported.");
                        return;
                    }
                    sendGenericError(res, 400, "WEBHOOK_INVALID_PAYLOAD", "Unable to read webhook request body.");
                    return;
                }
                next();
            });
        };
    }

    const cfgInit = getWebhookConfig?.() ?? {};
    const genericLimit = cfgInit.maxGenericBytes ?? WEBHOOK_MAX_GENERIC_BYTES;
    const providerLimit = cfgInit.maxProviderBytes ?? WEBHOOK_MAX_PROVIDER_BYTES;

    router.post("/s/:token", preflight(genericLimit), async (req, res) => {
        try {
            const webhookRuntime = await getWebhookRuntime();
            if (!webhookRuntime) {
                sendGenericError(res, 404, "WEBHOOKS_DISABLED", "Webhook ingress is disabled.");
                return;
            }
            const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            const result = await webhookRuntime.acceptSignalEndpoint(String(req.params.token || ""), {
                method: req.method,
                path: req.originalUrl || req.url,
                headers: req.headers,
                rawBody,
                socketRemoteAddress: req.socket?.remoteAddress ?? null,
                socketEncrypted: Boolean(req.socket?.encrypted),
            });
            res.status(result.status).json(result.body);
        } catch {
            // Never leak internal error details on public ingress 5xx responses.
            sendGenericError(res, 500, "INTERNAL_ERROR", "Webhook processing failed.");
        }
    });

    router.post("/c/:connectorId", preflight(providerLimit), async (req, res) => {
        try {
            const webhookRuntime = await getWebhookRuntime();
            if (!webhookRuntime) {
                sendGenericError(res, 404, "WEBHOOKS_DISABLED", "Webhook ingress is disabled.");
                return;
            }
            const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            const result = await webhookRuntime.acceptConnector(String(req.params.connectorId || ""), {
                method: req.method,
                path: req.originalUrl || req.url,
                headers: req.headers,
                rawBody,
                socketRemoteAddress: req.socket?.remoteAddress ?? null,
                socketEncrypted: Boolean(req.socket?.encrypted),
            });
            res.status(result.status).json(result.body);
        } catch {
            sendGenericError(res, 500, "INTERNAL_ERROR", "Webhook processing failed.");
        }
    });

    router.use((_req, res) => {
        sendGenericError(res, 404, "WEBHOOK_NOT_FOUND", "Webhook endpoint not found.");
    });

    return router;
}
