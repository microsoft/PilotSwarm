import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { createWebhookRouter } from "../api/webhooks.js";
import { createHostWebhookRuntime } from "../../host/src/webhook-host.js";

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

test("createHostWebhookRuntime allows unowned self-minted session endpoints (H1) and propagates isAdmin on admin bindings (L1)", async () => {
    const unownedId = "22222222-2222-4222-8222-222222222222";
    const otherId = "33333333-3333-4333-8333-333333333333";
    const childStaleId = "55555555-5555-4555-8555-555555555555";
    let capturedHost = null;
    const listCalls = [];
    const createCalls = [];

    const transport = {
        mgmt: {
            async getSession(id) {
                if (id === unownedId) return { sessionId: unownedId, owner: null, visibility: "private", isSystem: false, sessionKind: "chat" };
                if (id === otherId) return { sessionId: otherId, owner: { provider: "github", subject: "alice" }, visibility: "private", isSystem: false, sessionKind: "chat" };
                if (id === childStaleId) return { sessionId: childStaleId, owner: { provider: "github", subject: "bob" }, visibility: "shared_write", isSystem: false, sessionKind: "chat" };
                return null;
            },
            async getSessionAccess(id, viewer) {
                if (id === unownedId) return { rootSessionId: unownedId, isSystem: false, visibility: "private", owner: null, viewerIsOwner: false, viewerShareAccess: null };
                if (id === otherId) return { rootSessionId: otherId, isSystem: false, visibility: "private", owner: { provider: "github", subject: "alice" }, viewerIsOwner: viewer?.subject === "alice", viewerShareAccess: null };
                // Root is private even though child row had stale shared_write:
                if (id === childStaleId) return { rootSessionId: "root-bob", isSystem: false, visibility: "private", owner: { provider: "github", subject: "bob" }, viewerIsOwner: viewer?.subject === "bob", viewerShareAccess: null };
                return null;
            },
            createWebhookRuntime(host, config) {
                capturedHost = host;
                return { host, config };
            },
        },
        client: {
            async resumeSession() {
                return { async send() {} };
            },
        },
        async listCreatableAgents(owner, isAdmin) {
            listCalls.push({ owner, isAdmin });
            return isAdmin ? [{ name: "admin-only-agent", source: "app" }] : [];
        },
        async createSessionForAgent(agentName, opts) {
            createCalls.push({ agentName, isAdmin: opts.isAdmin, sessionId: opts.sessionId });
        },
    };

    createHostWebhookRuntime(transport, {
        config: { enabled: true, allowLoopbackHttp: true, publicOrigin: null, trustedProxyIps: [] },
        host: "127.0.0.1",
    });

    assert.ok(capturedHost);
    // H1: unowned session approves its own self-minted { provider: "session", subject: sessionId }
    assert.equal(await capturedHost.authorizeSessionWrite(unownedId, { provider: "session", subject: unownedId }), true);
    // H1: cross-session or owned session MUST NOT approve { provider: "session", subject: ... }
    assert.equal(await capturedHost.authorizeSessionWrite(unownedId, { provider: "session", subject: otherId }), false);
    assert.equal(await capturedHost.authorizeSessionWrite(otherId, { provider: "session", subject: otherId }), false);
    // Root-resolved visibility: child row's stale shared_write MUST NOT override private root!
    assert.equal(await capturedHost.authorizeSessionWrite(childStaleId, { provider: "github", subject: "alice" }), false);
    assert.equal(await capturedHost.authorizeSessionWrite(childStaleId, { provider: "github", subject: "bob" }), true);

    // L1: admin-created binding propagates isAdmin=true into listCreatableAgents and createSessionForAgent
    const adminTemplate = { config: { agentName: "admin-only-agent", namespace: "app", visibility: "private" } };
    const owner = { provider: "github", subject: "admin-1" };
    assert.equal(await capturedHost.authorizeTemplate(adminTemplate, owner, false), false);
    assert.equal(await capturedHost.authorizeTemplate(adminTemplate, owner, true), true);
    await capturedHost.createSessionFromTemplate({
        sessionId: "44444444-4444-4444-8444-444444444444",
        template: adminTemplate,
        owner,
        isAdmin: true,
        title: "Admin hook",
        prompt: "hi",
        receiptId: "whr_1",
    });
    assert.equal(createCalls[0].isAdmin, true);
});
