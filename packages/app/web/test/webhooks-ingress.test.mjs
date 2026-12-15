import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { createWebhookRouter } from "../api/webhooks.js";

async function startTestApp(router) {
    const app = express();
    app.use("/hooks", router);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

test("/hooks router enforces disabled 404, HTTPS guard, raw-byte pass-through, 413 cap, 415 gzip, and generic 500", async () => {
    let enabled = false;
    let useProxy = false;
    let receivedRaw = null;
    let shouldThrow = false;

        const router = createWebhookRouter({
        getWebhookConfig: () => ({
            enabled,
            allowLoopbackHttp: true,
            trustedProxyIps: useProxy ? ["127.0.0.1"] : [],
            maxGenericBytes: 64,
            maxProviderBytes: 128,
        }),
        getWebhookRuntime: async () => ({
            async acceptSignalEndpoint(token, req) {
                if (shouldThrow) throw new Error("sensitive db stack trace");
                receivedRaw = { token, raw: req.rawBody.toString("utf8") };
                return { status: 202, body: { accepted: true } };
            },
            async acceptConnector(connectorId, req) {
                receivedRaw = { connectorId, raw: req.rawBody.toString("utf8") };
                return { status: 202, body: { accepted: true, matched: 1 } };
            },
        }),
    });

    const srv = await startTestApp(router);
    try {
        // 1. Disabled -> 404 WEBHOOKS_DISABLED
        const r1 = await fetch(`${srv.url}/hooks/s/tok`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        assert.equal(r1.status, 404);
        assert.equal((await r1.json()).error.code, "WEBHOOKS_DISABLED");

        enabled = true;

        // 2. Exact raw bytes delivered to acceptSignalEndpoint
        const rawPayload = "{\"status\":  \"ok\"}";
        const r2 = await fetch(`${srv.url}/hooks/s/pswh_test`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: rawPayload,
        });
        assert.equal(r2.status, 202);
        assert.equal(receivedRaw.raw, rawPayload);

        // 3. Proxied plain-HTTP via trusted loopback proxy -> 400 WEBHOOK_HTTPS_REQUIRED (even with allowLoopbackHttp=true)
        useProxy = true;
        const r3 = await fetch(`${srv.url}/hooks/s/pswh_test`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-forwarded-for": "198.51.100.7",
                "x-forwarded-proto": "http",
            },
            body: "{}",
        });
        assert.equal(r3.status, 400);
        assert.equal((await r3.json()).error.code, "WEBHOOK_HTTPS_REQUIRED");
        useProxy = false;

        // 4. Oversized body -> 413 WEBHOOK_PAYLOAD_TOO_LARGE
        const r4 = await fetch(`${srv.url}/hooks/s/pswh_test`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pad: "x".repeat(200) }),
        });
        assert.equal(r4.status, 413);
        assert.equal((await r4.json()).error.code, "WEBHOOK_PAYLOAD_TOO_LARGE");

        // 5. Compressed body -> 415 WEBHOOK_CONTENT_ENCODING
        const r5 = await fetch(`${srv.url}/hooks/s/pswh_test`, {
            method: "POST",
            headers: { "content-type": "application/json", "content-encoding": "gzip" },
            body: "not-really-gzip",
        });
        assert.equal(r5.status, 415);
        assert.equal((await r5.json()).error.code, "WEBHOOK_CONTENT_ENCODING");

        // 6. Internal error -> generic 500 with zero leak
        shouldThrow = true;
        const r6 = await fetch(`${srv.url}/hooks/s/pswh_test`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(r6.status, 500);
        const body6 = await r6.json();
        assert.equal(body6.error.code, "INTERNAL_ERROR");
        assert.doesNotMatch(body6.error.message, /sensitive db/);
    } finally {
        await srv.close();
    }
});
