import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";
import express from "express";
import { WebhookRuntime, WEBHOOK_MAX_BODY_BYTES, PilotSwarmManagementClient } from "../../../sdk/dist/index.js";
import { createWebhookRouter, webhookRequestContext } from "../api/webhooks.js";
import { PortalRuntime } from "../runtime.js";
import { createApiRouter } from "../api/router.js";
import { assertWebhookBindPolicy, installJsonBodyLimits } from "../server.js";
import { resolveAuthProviderId } from "../auth/config.js";
import { webhookHostConfig, authorizeWebhookTemplate } from "../../host/src/webhook-host.js";
import { NodeSdkTransport } from "../../host/src/node-sdk-transport.js";

const secret = "local-only-synthetic-hook-secret";
const connectorId = "whc_00000000-0000-4000-8000-000000000001";
const actor = { provider: "test", subject: "owner" };
const config = { enabled: true, allowLoopbackHttp: true, trustedProxyIps: [] };
const fixtureBody = '{\n"repository":{"id":123},"action":"completed","workflow_run":{"id":456,"status":"completed","conclusion":"success"}\n}';
const sign = raw => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;

test("trusted proxy chains use the rightmost untrusted address and reject malformed trusted chains", () => {
    const request = values => ({ socket: { remoteAddress: "::ffff:10.0.0.2" }, rawHeaders: [
        "X-Forwarded-Proto", "https", "X-Forwarded-For", values,
    ] });
    assert.equal(webhookRequestContext(request("203.0.113.9, 198.51.100.3, 10.0.0.1"), ["10.0.0.2", "10.0.0.1"]).peerAddress, "198.51.100.3");
    assert.throws(() => webhookRequestContext(request("not-an-ip"), ["10.0.0.2"]), error => error.status === 400);
    assert.equal(webhookRequestContext(request("198.51.100.3"), []).peerAddress, "10.0.0.2");
    const multi = request("203.0.113.9");
    multi.rawHeaders.push("X-Forwarded-For", "198.51.100.3, 10.0.0.1");
    assert.equal(webhookRequestContext(multi, ["10.0.0.2", "10.0.0.1"]).peerAddress, "198.51.100.3");
    for (const address of ["192.0.2.128", "::ffff:192.0.2.128", "::ffff:c000:280"]) {
        assert.equal(webhookRequestContext(request(address), ["10.0.0.2"]).peerAddress, "192.0.2.128");
    }
    assert.throws(() => webhookRequestContext(request("fe80::1%scope"), ["10.0.0.2"]),
        error => error.status === 400 && error.code === "WEBHOOK_INVALID");
    assert.equal(webhookRequestContext({
        socket: { remoteAddress: "2001:0db8:0:0:0:0:0:2" },
        rawHeaders: ["X-Forwarded-For", "2001:db8::9, 2001:0db8::1"],
    }, ["2001:db8::2", "2001:db8::1"]).peerAddress, "2001:db8::9");
});

test("trusted forwarding accepts endpoint ports without reinterpreting bare IPv6", () => {
    const request = value => ({ socket: { remoteAddress: "10.0.0.2" },
        rawHeaders: ["X-Forwarded-For", value] });
    for (const [value, expected] of [
        ["192.0.2.128:1024", "192.0.2.128"],
        ["[2001:0db8:0::9]:65535", "2001:db8::9"],
        ["[::ffff:c000:280]:1", "192.0.2.128"],
        ["2001:db8::9:443", "2001:db8::9:443"],
    ]) assert.equal(webhookRequestContext(request(value), ["10.0.0.2"]).peerAddress, expected);
    const chain = request("203.0.113.9:1234, [2001:0db8::3]:54321");
    chain.rawHeaders.push("X-Forwarded-For", "10.0.0.1:443, [2001:db8::1]:65535");
    assert.equal(webhookRequestContext(chain, ["10.0.0.2", "10.0.0.1", "2001:db8::1"]).peerAddress, "2001:db8::3");
});

test("trusted forwarding rejects malformed endpoints and out-of-range ports anywhere in the chain", () => {
    for (const value of [
        "192.0.2.1:0", "192.0.2.1:65536", "192.0.2.1:-1", "192.0.2.1:+443",
        "192.0.2.1:443.0", "192.0.2.1:1e2", "192.0.2.1: 443",
        "[2001:db8::1]:65536", "[2001:db8::1]:", "[2001:db8::1]",
        "[192.0.2.1]:443", "[fe80::1%scope]:443", "example.invalid:443",
        "malformed, 198.51.100.3:443",
    ]) assert.throws(() => webhookRequestContext({
        socket: { remoteAddress: "10.0.0.2" }, rawHeaders: ["X-Forwarded-For", value],
    }, ["10.0.0.2"]), error => error.status === 400 && error.code === "WEBHOOK_INVALID", value);
});

test("public binds reject the resolved development provider regardless of spelling, plugin source or public origin", () => {
    for (const env of [{ PORTAL_AUTH_PROVIDER: " DEV " }, {}]) {
        const provider = resolveAuthProviderId({ env, pluginAuthConfig: { provider: " Dev " } });
        assert.throws(() => assertWebhookBindPolicy({ config: { enabled: true }, host: "0.0.0.0", provider }), /portal authentication/);
        assert.doesNotThrow(() => assertWebhookBindPolicy({ config: { enabled: true }, host: "::1", provider }));
        assert.throws(() => assertWebhookBindPolicy({ config: { enabled: true, publicOrigin: "https://example.invalid" },
            host: "::1", provider }), /portal authentication/);
    }
});

test("public development-auth webhook hosts are rejected while explicit local development remains available", () => {
    for (const provider of [" DEV ", "none", "entra"]) {
        const config = webhookHostConfig({ PILOTSWARM_WEBHOOKS_ENABLED: "true", PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN: "https://example.invalid" });
        assert.throws(() => assertWebhookBindPolicy({ config, host: "127.0.0.1", provider,
            allowUnauthenticated: provider === "entra" }), /portal authentication/);
    }
    assert.equal(webhookHostConfig({ PORTAL_AUTH_PROVIDER: "dev", PILOTSWARM_WEBHOOKS_ENABLED: "true",
        PILOTSWARM_WEBHOOK_ALLOW_LOOPBACK_HTTP: "true" }).enabled, true);
});

test("failed connector authentication never consumes a known connector's origin quota", async () => {
    let rates = 0;
    const store = { preflight: async () => true,
        ingressConfig: async () => ({ id: connectorId, provider: "github",
            auth: { mode: "github-hmac-sha256", secretRef: "FIXTURE" } }),
        originRate: async () => { rates++; return true; }, ingressFailure: async () => {} };
    const runtime = new WebhookRuntime(store, { client: {}, secretResolver: async () => secret });
    await assert.rejects(runtime.acceptConnector(connectorId, {
        rawBody: Buffer.from("{}"), headers: { "content-type": "application/json" },
        peerAddress: "127.0.0.1", secure: true,
    }), error => error.code === "WEBHOOK_AUTH_FAILED");
    assert.equal(rates, 0);
});

test("persisted refused receipts are not counted again as ingress failures", async () => {
    let failures = 0;
    const store = { preflight: async () => true, originRate: async () => true,
        ingressConfig: async () => ({ id: "endpoint" }), ingressFailure: async () => { failures++; },
        accept: async () => ({ accepted: false, code: "WEBHOOK_SOURCE_FORBIDDEN", failureRecorded: true }) };
    const runtime = new WebhookRuntime(store, { client: {} });
    await assert.rejects(runtime.acceptSignalEndpoint(`pswh_${"a".repeat(43)}`, {
        rawBody: Buffer.from("{}"), headers: { "content-type": "application/json" },
        peerAddress: "127.0.0.1", secure: true,
    }), error => error.code === "WEBHOOK_SOURCE_FORBIDDEN");
    assert.equal(failures, 0);
});

test("routing deadline is terminal and fences side effects after a late policy callback", async () => {
    let resolvePolicy, enqueued = 0, finishes = [];
    const claim = { receiptId: "receipt", leaseToken: "lease", owner: actor, sessionId: "session", signalId: "signal",
        action: { type: "create_session" }, template: { config: { namespace: "app" }, prompt: {} },
        event: { provider: "github" }, coalesced: false };
    let claimed = false;
    const store = { claim: async () => claimed ? [] : (claimed = true, [claim]), routeContext: async () => claim,
        finish: async (...args) => { finishes.push(args); } };
    const runtime = new WebhookRuntime(store, { routeTimeoutMs: 5,
        authorizeTemplate: () => new Promise(resolve => { resolvePolicy = resolve; }),
        client: { createSession: async () => { enqueued++; } } });
    assert.equal(await runtime.runOnce(), 1);
    assert.equal(finishes[0][2], "dead_lettered");
    assert.equal(finishes[0][3], "WEBHOOK_ROUTE_TIMEOUT");
    assert.equal(finishes[0][4], false);
    resolvePolicy(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(enqueued, 0);
});

test("transport start failure always cleans up and can be retried", async () => {
    const runtime = Object.create(PortalRuntime.prototype);
    let stops = 0, starts = 0;
    Object.assign(runtime, { started: false, startPromise: null,
        transport: { start: async () => { if (++starts === 1) throw new Error("partial start"); },
            stop: async () => { stops++; } } });
    await assert.rejects(runtime.start(), /partial start/);
    assert.equal(stops, 1);
    await runtime.start();
    assert.equal(runtime.started, true);
    await runtime.stop();
});

test("a direct host start failure cleans partially initialized transport resources", async () => {
    const transport = Object.create(NodeSdkTransport.prototype);
    let cleaned = false;
    Object.assign(transport, { _start: async () => { throw new Error("Partial host startup"); },
        stop: async () => { cleaned = true; } });
    await assert.rejects(transport.start(), /Partial host startup/);
    assert.equal(cleaned, true);
});

test("a webhook shutdown error does not prevent log/client/management cleanup", async () => {
    const transport = Object.create(NodeSdkTransport.prototype), calls = [];
    Object.assign(transport, { sessionHandles: new Map(), workers: [],
        stopLogTail: async () => { calls.push("logs"); },
        webhookRuntime: { stop: async () => { calls.push("webhook"); throw new Error("Observer failed"); } },
        client: { stop: async () => { calls.push("client"); } },
        mgmt: { stop: async () => { calls.push("management"); } } });
    await assert.rejects(transport.stop(), AggregateError);
    assert.deepEqual(calls, ["logs", "webhook", "client", "management"]);
    assert.equal(transport.webhookRuntime, null);
    assert.equal(transport.client, null);
    assert.deepEqual(transport.workers, []);
});

async function serverFor(app) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return { base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

test("public ingress keeps internal five-hundred codes in diagnostics only", async () => {
    const observed = [];
    const app = express();
    app.use("/hooks", createWebhookRouter({ config, onError: code => observed.push(code),
        runtime: { getWebhookRuntime: async () => { throw Object.assign(new Error("private diagnostic"),
            { code: "WEBHOOK_SECRET_UNAVAILABLE", status: 503 }); } } }));
    const server = await serverFor(app);
    try {
        const response = await fetch(`${server.base}/hooks/c/${connectorId}`, {
            method: "POST", headers: { "content-type": "application/json" }, body: "{}",
        });
        assert.equal(response.status, 503);
        assert.deepEqual((await response.json()).error, {
            code: "WEBHOOK_UNAVAILABLE", message: "Webhook service is unavailable.",
        });
        assert.deepEqual(observed, ["WEBHOOK_SECRET_UNAVAILABLE"]);
    } finally { await server.close(); }
});

test("a late ingress failure destroys an already-started response instead of sending JSON again", async () => {
    let responses = 0;
    let activeResponse;
    const app = express();
    app.use((_req, res, next) => {
        const json = res.json.bind(res);
        res.json = (...args) => { responses++; return json(...args); };
        activeResponse = res;
        next();
    });
    app.use("/hooks", createWebhookRouter({ config, onError: () => {},
        runtime: { getWebhookRuntime: async () => {
            activeResponse.write("partial");
            throw new Error("late failure");
        } } }));
    const server = await serverFor(app);
    try {
        await assert.rejects(async () => {
            const response = await fetch(`${server.base}/hooks/c/${connectorId}`, {
                method: "POST", headers: { "content-type": "application/json" }, body: "{}",
            });
            await response.text();
        });
        assert.equal(responses, 0);
    } finally { await server.close(); }
});

async function ingressFixture(options = {}) {
    const accepted = [], counters = [];
    const store = {
        preflight: async () => true, originRate: async () => true,
        ingressConfig: async () => ({ id: connectorId, revision: 1, provider: "github",
            source: { repositoryId: "123" }, auth: { mode: "github-hmac-sha256", secretRef: "FIXTURE" } }),
        ingressFailure: async (_id, outcome) => { counters.push(outcome); },
        accept: async (...args) => { accepted.push(args); return { accepted: true }; },
    };
    const backend = new WebhookRuntime(store, { client: {}, secretResolver: async () => secret, allowLoopbackHttp: true, ...options.backend });
    const app = express();
    app.set("trust proxy", true);
    app.use("/hooks", createWebhookRouter({
        runtime: { getWebhookRuntime: async () => backend }, config: { ...config, ...options.config },
        onError: code => counters.push(code),
    }));
    // Mirrors production: the shared JSON parser must never touch hook bodies.
    installJsonBodyLimits(app, { workspaceFileMb: 20 });
    const server = await serverFor(app);
    const post = (body = fixtureBody, headers = {}) => fetch(`${server.base}/hooks/c/${connectorId}`, {
        method: "POST", body,
        headers: { "content-type": "application/json", "x-github-event": "workflow_run",
            "x-github-delivery": "local-delivery", "x-hub-signature-256": sign(body), ...headers },
    });
    return { ...server, app, post, accepted, counters };
}

test("public ingress authenticates exact bytes before normalization and accepts without routing", async () => {
    const fixture = await ingressFixture();
    try {
        const response = await fixture.post();
        assert.equal(response.status, 202);
        assert.deepEqual(await response.json(), { accepted: true });
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(fixture.accepted.length, 1);
        assert.equal(fixture.accepted[0][5].buildId, "456");
        assert.equal(fixture.accepted[0][5].conclusion, "success");
        assert.equal(fixture.accepted[0][5].provider, "github");
        const altered = JSON.stringify(JSON.parse(fixtureBody));
        const rejected = await fixture.post(altered, { "x-hub-signature-256": sign(fixtureBody) });
        assert.equal(rejected.status, 401);
        assert.equal(fixture.accepted.length, 1);
    } finally { await fixture.close(); }
});

test("workspace uploads keep their larger JSON limit without widening webhook or general API limits", async () => {
    const fixture = await ingressFixture();
    fixture.app.use((req, res) => res.json({ bytes: req.body?.call?.contentBase64?.length }));
    fixture.app.use((error, _req, res, _next) => res.status(error.status || 500).json({ type: error.type }));
    try {
        const size = 3 * 1024 * 1024;
        const body = JSON.stringify({ call: { contentBase64: "x".repeat(size) } });
        const post = path => fetch(`${fixture.base}/api/v1${path}`, {
            method: "POST", headers: { "content-type": "application/json" }, body,
        });
        for (const path of ["/management/sessions/s1/workspace/files", "/management/sessions/s1/canvas-workspace"]) {
            const response = await post(path);
            assert.equal(response.status, 200, path);
            assert.deepEqual(await response.json(), { bytes: size });
        }
        assert.equal((await post("/management/sessions/s1/rename")).status, 413);
        assert.equal((await fixture.post(body)).status, 413);
        assert.equal(fixture.accepted.length, 0);
        assert.equal((await fixture.post()).status, 202);
        assert.equal(fixture.accepted.length, 1);
    } finally { await fixture.close(); }
});

test("signed GitHub setup ping is normalized without treating it as a PR/build event", async () => {
    const fixture = await ingressFixture();
    try {
        const response = await fixture.post('{"zen":"setup","repository":{"id":123},"hook_id":99}', { "x-github-event": "ping" });
        assert.equal(response.status, 202);
        assert.deepEqual(fixture.accepted[0][5], { version: 1, provider: "github", repositoryId: "123", eventType: "ping", action: "ping" });
    } finally { await fixture.close(); }
});

test("compressed, oversized and wrong-content-type requests fail before any durable acceptance", async () => {
    const fixture = await ingressFixture();
    try {
        for (const [body, headers, status] of [
            [fixtureBody, { "content-encoding": "gzip" }, 415],
            ["x".repeat(WEBHOOK_MAX_BODY_BYTES + 1), {}, 413],
            [fixtureBody, { "content-type": "text/plain" }, 415],
        ]) {
            const response = await fixture.post(body, headers);
            assert.equal(response.status, status);
            assert.equal((await response.json()).ok, false);
        }
        assert.equal(fixture.accepted.length, 0);
        assert.equal((await fixture.post(fixtureBody, { "content-encoding": "IDENTITY" })).status, 202);
        assert.equal(fixture.accepted.length, 1);
    } finally { await fixture.close(); }
});

test("disabled ingress and unknown hook paths do not reflect bearer capability strings", async () => {
    const fixture = await ingressFixture({ config: { enabled: false } });
    try {
        const response = await fixture.post();
        assert.equal(response.status, 404);
        assert.equal(fixture.accepted.length, 0);
        const token = "sensitive-capability-do-not-echo";
        const unknown = await fetch(`${fixture.base}/hooks/s/${token}`);
        assert.equal(unknown.status, 404);
        assert.ok(!(await unknown.text()).includes(token));
    } finally { await fixture.close(); }
});

test("malformed capability paths never reach Express's reflective error page", async () => {
    const fixture = await ingressFixture();
    try {
        const token = `pswh_${"x".repeat(43)}`;
        const response = await fetch(`${fixture.base}/hooks/s/${token}%ED%A0%80`, { method: "POST" });
        assert.equal(response.status, 400);
        assert.match(response.headers.get("content-type"), /application\/json/);
        assert.ok(!(await response.text()).includes(token));
        assert.equal(fixture.accepted.length, 0);
    } finally { await fixture.close(); }
});

test("webhook TLS uses socket state or explicitly trusted peers, not Express proxy trust", () => {
    const req = { socket: { remoteAddress: "::ffff:127.0.0.1" },
        rawHeaders: ["X-Forwarded-Proto", "https", "X-Forwarded-For", "203.0.113.1"] };
    assert.equal(webhookRequestContext(req).secure, false);
    assert.equal(webhookRequestContext(req).peerAddress, "127.0.0.1");
    assert.equal(webhookRequestContext(req, ["127.0.0.1"]).secure, true);
    assert.equal(webhookRequestContext({ ...req, rawHeaders: ["X-Forwarded-Proto", "https,http"] }, ["127.0.0.1"]).secure, false);
    assert.equal(webhookRequestContext({ ...req, rawHeaders: ["X-Forwarded-Proto", "https", "x-forwarded-proto", "https"] }, ["127.0.0.1"]).secure, false);
    assert.equal(webhookRequestContext({ socket: { encrypted: true, remoteAddress: "203.0.113.1" }, rawHeaders: [] }).secure, true);
    assert.throws(() => webhookRequestContext({ ...req, rawHeaders: ["X-GitHub-Delivery", "a", "x-github-delivery", "b"] }), /headers/);
});

test("server config refuses permissive proxy wildcards and non-HTTPS public origins", () => {
    assert.deepEqual(webhookHostConfig({}), { enabled: false, allowLoopbackHttp: false, publicOrigin: undefined, trustedProxyIps: [] });
    assert.equal(webhookHostConfig({ PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN: "https://hooks.example.invalid/" }).publicOrigin, "https://hooks.example.invalid");
    assert.throws(() => webhookHostConfig({ PILOTSWARM_WEBHOOKS_ENABLED: "yes" }), /true or false/);
    assert.throws(() => webhookHostConfig({ PILOTSWARM_WEBHOOK_TRUSTED_PROXY_IPS: "*" }), /explicit IP/);
    assert.throws(() => webhookHostConfig({ PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN: "http://example.invalid" }), /HTTPS/);
    assert.throws(() => webhookHostConfig({ PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN: "https://example.invalid/hooks" }), /HTTPS/);
});

test("template placement rechecks current agent, namespace and generic-creation policy", async () => {
    let calls = 0;
    const transport = { getSessionCreationPolicy: () => ({ creation: { mode: "allowlist", allowGeneric: false } }),
        listCreatableAgents: async () => [{ name: "reviewer", source: "package", packageName: "devops" },
            { name: "internal", source: "builtin", supportsDirectStart: false }],
        _authorizePackageAgentCreate: async () => { calls++; } };
    const template = input => ({ source: { repositoryId: "123" }, config: input });
    assert.equal(await authorizeWebhookTemplate(transport, template({ namespace: "app" }), actor), false);
    assert.equal(await authorizeWebhookTemplate(transport, template({ agentName: "reviewer", namespace: "app" }), actor), false);
    assert.equal(await authorizeWebhookTemplate(transport, template({ agentName: "internal", namespace: "app" }), actor), false);
    assert.equal(await authorizeWebhookTemplate(transport, template({ agentName: "reviewer", namespace: "devops" }), actor), false,
        "Package templates must fail closed until webhook routing composes the host package agent.");
    assert.equal(calls, 0);
    transport.listCreatableAgents = async () => [{ name: "reviewer", source: "package", packageName: "app" }];
    assert.equal(await authorizeWebhookTemplate(transport, template({ agentName: "reviewer", namespace: "app" }), actor), false);
    assert.equal(calls, 0);
    transport.listCreatableAgents = async () => [{ name: "reviewer", source: "app", namespace: "app" }];
    assert.equal(await authorizeWebhookTemplate(transport, template({ agentName: "reviewer", namespace: "app" }), actor), true);
    assert.equal(calls, 1);
    transport.listCreatableAgents = async () => [];
    assert.equal(await authorizeWebhookTemplate(transport, template({ agentName: "reviewer", namespace: "devops" }), actor), false);
});

test("HTTP/RPC management stamps trusted viewer identity and requires a committed current role", async () => {
    const calls = [], roles = [];
    const runtime = Object.create(PortalRuntime.prototype);
    Object.assign(runtime, {
        started: true, start: async () => {},
        authz: { enforce: true, systemVisibility: "read", defaultVisibility: "private", adminScope: "unrestricted" },
        _breakGlassSeen: new Map(),
        transport: {
            recordUserRole: async (principal, role) => roles.push({ principal, role }),
            mgmt: {
                createWebhookBinding: async (...args) => { calls.push(args); return { id: "binding" }; },
                listWebhookConnectors: async viewer => { calls.push(viewer); return []; },
                replayWebhookReceipt: async (...args) => { calls.push(args); return { status: "matched" }; },
            },
        },
    });
    const auth = { principal: actor, authorization: { allowed: true, role: "user" } };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({ runtime, requireAuth: (req, _res, next) => { req.auth = auth; next(); } }));
    const server = await serverFor(app);
    try {
        const input = { label: "Fixed binding", connectorId, filters: { action: "opened" },
            action: { type: "raise_signal", sessionId: "target", signalName: "ready" } };
        const response = await fetch(`${server.base}/api/v1/webhooks/bindings`, { method: "POST",
            headers: { "content-type": "application/json" }, body: JSON.stringify({ input, viewer: { isAdmin: true, principal: { subject: "forged" } } }) });
        assert.equal(response.status, 200);
        assert.deepEqual(calls[0][0], input);
        assert.equal(calls[0][1].isAdmin, false);
        assert.equal(calls[0][1].principal.subject, actor.subject);
        assert.equal(roles[0].role, "user");
        const forbidden = await fetch(`${server.base}/api/v1/webhooks/connectors`, { method: "POST",
            headers: { "content-type": "application/json" }, body: "{}" });
        assert.equal(forbidden.status, 403);
        const deniedRetention = await fetch(`${server.base}/api/v1/webhooks/retention`, { method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ patch: { expectedRevision: 1, receiptRetentionDays: 90, replayRetentionDays: 7 } }) });
        assert.equal(deniedRetention.status, 403);
        runtime.transport.recordUserRole = async () => { throw new Error("role store failed"); };
        await assert.rejects(runtime.call("listWebhookConnectors", {}, auth), /role store/);
        assert.equal(calls.length, 1);
    } finally { await server.close(); }
});

test("all webhook management methods round-trip through the public web client and generated HTTP routes", async () => {
    const calls = [];
    const runtime = { call: async (method, params) => { calls.push({ method, params }); return { method, params }; } };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({ runtime, requireAuth: (req, _res, next) => {
        req.auth = { principal: actor, authorization: { allowed: true, role: "admin" } };
        next();
    } }));
    const server = await serverFor(app);
    const client = new PilotSwarmManagementClient({ apiUrl: server.base });
    const sessionId = "00000000-0000-4000-8000-000000000002";
    const viewer = { principal: { provider: "forged", subject: "forged" }, isAdmin: true };
    const patch = { expectedRevision: 1, state: "disabled" };
    const cases = [
        ["createSignalEndpoint", [sessionId, "ready", { maxUses: 1 }, viewer], { sessionId, signalName: "ready", options: { maxUses: 1 } }],
        ["listSignalEndpoints", [sessionId, viewer], { sessionId }],
        ["revokeSignalEndpoint", ["sgep_fixture", viewer], { endpointId: "sgep_fixture" }],
        ...[["Connector", "connectorId"], ["Binding", "bindingId"], ["SessionTemplate", "templateId"]].flatMap(([kind, field]) => [
            [`createWebhook${kind}`, [{ label: kind }, viewer], { input: { label: kind } }],
            [`listWebhook${kind}s`, [viewer], {}],
            [`updateWebhook${kind}`, ["fixture", patch, viewer], { [field]: "fixture", patch }],
            [`revokeWebhook${kind}`, ["fixture", viewer], { [field]: "fixture" }],
        ]),
        ["testWebhookBinding", ["fixture", { event: { version: 1 } }, viewer], { bindingId: "fixture", event: { version: 1 } }],
        ["listWebhookReceipts", [{ status: "dead_lettered", limit: 10, before: "whr_before" }, viewer],
            { query: { status: "dead_lettered", limit: 10, before: "whr_before" } }],
        ["getWebhookReceipt", ["whr_fixture", viewer], { receiptId: "whr_fixture" }],
        ["replayWebhookReceipt", ["whr_fixture", { confirmed: true }, viewer], { receiptId: "whr_fixture", confirmed: true }],
        ["getWebhookMetrics", [viewer], {}],
        ["updateWebhookRetentionPolicy", [{ expectedRevision: 1, receiptRetentionDays: 90, replayRetentionDays: 7 }, viewer],
            { patch: { expectedRevision: 1, receiptRetentionDays: 90, replayRetentionDays: 7 } }],
    ];
    try {
        for (const [method, args, params] of cases) {
            const result = await client[method](...args);
            assert.deepEqual(result, { method, params }, method);
        }
        assert.equal(calls.length, 21);
        assert.ok(!JSON.stringify(calls).includes("forged"));
    } finally {
        await client.stop();
        await server.close();
    }
});
