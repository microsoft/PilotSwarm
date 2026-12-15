import express from "express";
import { isIP } from "node:net";
import { WEBHOOK_MAX_BODY_BYTES, WEBHOOK_MAX_GENERIC_BYTES } from "pilotswarm-sdk";

const HEADERS = new Set([
    "content-type", "content-encoding", "authorization", "x-hub-signature-256",
    "x-github-delivery", "x-github-event", "x-signature-256", "idempotency-key",
]);
const normalizePeer = value => {
    const address = String(value || "").replace(/^::ffff:(?=\d+\.)/i, "");
    if (address.includes("%")) return "";
    if (isIP(address) === 6) {
        const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
        const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
        if (mapped) {
            const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
            return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
        }
        return canonical;
    }
    return address;
};

const normalizeForwardedPeer = value => {
    const address = value.trim();
    if (isIP(address)) return normalizePeer(address);
    const bracketed = address.startsWith("[");
    const endpoint = (bracketed ? /^\[([^\]]+)\]:(\d+)$/ : /^([^:]+):(\d+)$/).exec(address);
    if (!endpoint || isIP(endpoint[1]) !== (bracketed ? 6 : 4)) return "";
    const port = Number(endpoint[2]);
    return port >= 1 && port <= 65535 ? normalizePeer(endpoint[1]) : "";
};

export function webhookRequestContext(req, trustedProxyIps = []) {
    const socketPeer = normalizePeer(req.socket.remoteAddress);
    let peerAddress = socketPeer;
    const headers = {};
    const forwarded = [];
    const addresses = [];
    if (req.rawHeaders.length > 200) throw Object.assign(new Error("Too many request headers."), { status: 400, code: "WEBHOOK_INVALID" });
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index].toLowerCase();
        const value = req.rawHeaders[index + 1];
        if (name === "x-forwarded-proto") forwarded.push(value);
        if (name === "x-forwarded-for") addresses.push(value);
        if (!HEADERS.has(name)) continue;
        if (Object.hasOwn(headers, name) || typeof value !== "string" || value.length > 2048) {
            throw Object.assign(new Error("Invalid webhook headers."), { status: 400, code: "WEBHOOK_INVALID" });
        }
        headers[name] = value;
    }
    const trusted = new Set(trustedProxyIps.map(normalizePeer).filter(value => isIP(value)));
    if (trusted.has(socketPeer) && addresses.length) {
        const chain = addresses.join(",").split(",").map(normalizeForwardedPeer);
        if (chain.length > 16 || chain.some(value => !isIP(value))) {
            throw Object.assign(new Error("Invalid forwarding chain."), { status: 400, code: "WEBHOOK_INVALID" });
        }
        for (let index = chain.length - 1; index >= 0; index--) {
            peerAddress = chain[index];
            if (!trusted.has(peerAddress)) break;
        }
    }
    return {
        headers, peerAddress,
        secure: req.socket.encrypted === true
            || (trusted.has(socketPeer) && forwarded.length === 1 && forwarded[0] === "https"),
    };
}

/** Own authentication, exact bytes, no decompression, and no capability-token logging. */
export function createWebhookRouter({ runtime, config, onError = code => console.error(`[webhooks] ingress: ${code}`) }) {
    const router = express.Router();
    const fail = (res, error) => {
        const status = error?.type === "entity.too.large" ? 413 : error?.type === "encoding.unsupported" ? 415
            : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
        const diagnosticCode = status === 413 ? "WEBHOOK_TOO_LARGE" : status === 415 ? "WEBHOOK_CONTENT_TYPE"
            : typeof error?.code === "string" && /^WEBHOOK[A-Z_]*$/.test(error.code) ? error.code : "WEBHOOK_UNAVAILABLE";
        if (status >= 500) onError(diagnosticCode);
        if (res.headersSent) { res.destroy(); return; }
        const code = status >= 500 ? "WEBHOOK_UNAVAILABLE" : diagnosticCode;
        if (status === 429) res.set("Retry-After", "60");
        res.set("Cache-Control", "no-store");
        const message = status >= 500 ? "Webhook service is unavailable." : status === 404 ? "Webhook endpoint not found."
            : status === 413 ? "Webhook body is too large." : status === 415 ? "Only uncompressed JSON is supported."
                : status === 401 ? "Webhook authentication failed." : status === 429 ? "Webhook request limit exceeded."
                    : "Webhook request rejected.";
        res.status(status).json({ ok: false, error: { code, message } });
    };
    router.use((_req, res, next) => {
        res.set("Cache-Control", "no-store");
        if (!config.enabled) return res.status(404).json({ ok: false, error: { code: "WEBHOOKS_DISABLED", message: "Webhook ingress is disabled." } });
        next();
    });
    for (const kind of ["s", "c"]) {
        const raw = express.raw({ type: () => true, inflate: false,
            limit: kind === "s" ? WEBHOOK_MAX_GENERIC_BYTES : WEBHOOK_MAX_BODY_BYTES });
        router.post(`/${kind}/:key`, (req, res) => {
            let context;
            try {
                context = webhookRequestContext(req, config.trustedProxyIps);
                if (kind === "s" && !/^pswh_[A-Za-z0-9_-]{43}$/.test(req.params.key)
                    || kind === "c" && !/^whc_[a-zA-Z0-9-]{36}$/.test(req.params.key)) {
                    throw Object.assign(new Error("Endpoint not found."), { status: 404, code: "WEBHOOK_NOT_FOUND" });
                }
                if (!context.secure && !(config.allowLoopbackHttp
                    && ["127.0.0.1", "::1"].includes(normalizePeer(req.socket.remoteAddress)))) {
                    throw Object.assign(new Error("HTTPS is required."), { status: 400, code: "WEBHOOK_HTTPS_REQUIRED" });
                }
                if (!/^application\/json(?:\s*;.*)?$/i.test(context.headers["content-type"] || "")
                    || context.headers["content-encoding"] && context.headers["content-encoding"].toLowerCase() !== "identity") {
                    throw Object.assign(new Error("Uncompressed JSON is required."), { status: 415, code: "WEBHOOK_CONTENT_TYPE" });
                }
            }
            catch (error) { fail(res, error); return; }
            raw(req, res, error => {
                if (error) { fail(res, error); return; }
                Promise.resolve().then(async () => {
                    const ingress = await runtime.getWebhookRuntime();
                    const input = { ...context, rawBody: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0) };
                    const result = kind === "s" ? await ingress.acceptSignalEndpoint(req.params.key, input)
                        : await ingress.acceptConnector(req.params.key, input);
                    res.status(result.status).json(result.body);
                }).catch(error => fail(res, error));
            });
        });
    }
    router.use((_req, res) => res.status(404).json({ ok: false, error: { code: "WEBHOOK_NOT_FOUND", message: "Webhook endpoint not found." } }));
    router.use((error, _req, res, _next) => fail(res, error));
    return router;
}
