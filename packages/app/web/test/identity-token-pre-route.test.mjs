/**
 * Identity sessions — the pre-route error boundary, web side.
 *
 * JSON parsing and HTTP authentication run before any route's own error handling. On both the versioned API
 * (/api/v1) and the legacy RPC route (/api/rpc), through the real startServer stack:
 *   malformed JSON → fixed 400, oversized body → fixed 413, missing/invalid auth → fixed 401,
 *   policy denial → fixed 403 (no policy reason), an authentication exception → fixed 500.
 * Each answer is a fixed JSON envelope from a closed set: no echo of the body or input, no stack, no HTML, and
 * nothing from the request reaches the parser or auth logs.
 *
 * Synthetic markers only. Run: node --test web/test/identity-token-pre-route.test.mjs
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import http from "node:http";

const MARK = "t23-pre";
const FIXED = {
    400: { code: "INVALID_REQUEST", message: "Malformed request body." },
    401: { code: "UNAUTHORIZED", message: "Unauthorized." },
    403: { code: "FORBIDDEN", message: "Forbidden." },
    413: { code: "PAYLOAD_TOO_LARGE", message: "Request body too large." },
    500: { code: "INTERNAL_ERROR", message: "Internal server error" },
};
const ROUTES = [
    { label: "v1", method: "POST", path: "/api/v1/sessions/s1/messages", body: () => JSON.stringify({ prompt: "hello" }) },
    { label: "rpc", method: "POST", path: "/api/rpc", body: () => JSON.stringify({ method: "listSessions", params: {} }) },
];

const web = new URL("../", import.meta.url);
let server, compatibleServer, base, compatibleBase;
const logged = [];
const savedEnv = { ...process.env };
const originals = {};

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:",
        PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true",
        PORTAL_STRICT_WIRE_ERRORS: "1",
    });
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
    const { getAuthProvider } = await import(new URL("auth.js", web));
    const provider = getAuthProvider();
    const authenticate = provider.authenticateRequest.bind(provider);
    mock.method(provider, "authenticateRequest", (token, req) => {
        if (token === "test-no-role") return { provider: "dev", subject: "unprivileged", roles: ["auditor"] };
        if (token === "test-throws") throw Object.assign(new Error(`identity provider failed for ${MARK}`), { status: 400, stack: `Error: ${MARK}\n    at idp (${MARK}.js:1:1)` });
        return authenticate(token, req);
    });
    const { startServer } = await import(new URL("server.js", web));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    base = { host: "127.0.0.1", port: server.address().port };
    // Capture every console and stderr write from here on: parser and auth logs must never carry request data.
    for (const name of ["error", "warn", "log", "info", "debug"]) {
        originals[name] = console[name];
        console[name] = (...args) => { logged.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" ")); };
    }
    originals.stderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => { logged.push(String(chunk)); return originals.stderr(chunk, ...rest); };
    delete process.env.PORTAL_STRICT_WIRE_ERRORS;
    compatibleServer = await startServer({ port: 0, host: "127.0.0.1" });
    compatibleBase = { host: "127.0.0.1", port: compatibleServer.address().port };
    process.env.PORTAL_STRICT_WIRE_ERRORS = "1";
});

after(async () => {
    for (const name of ["error", "warn", "log", "info", "debug"]) if (originals[name]) console[name] = originals[name];
    if (originals.stderr) process.stderr.write = originals.stderr;
    for (const instance of [compatibleServer, server]) {
        if (!instance) continue;
        await instance.stopPortal();
        process.removeListener("SIGINT", instance.stopPortal);
        process.removeListener("SIGTERM", instance.stopPortal);
    }
    mock.restoreAll();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
});

function send({ method, path, token, body, contentType = "application/json", endpoint = base }) {
    return new Promise((resolve, reject) => {
        const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}) };
        if (body !== undefined) { headers["content-type"] = contentType; headers["content-length"] = Buffer.byteLength(body); }
        const req = http.request({ ...endpoint, method, path, headers }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

function assertFixed(res, status, label) {
    assert.equal(res.status, status, `${label}: status`);
    assert.match(String(res.headers["content-type"] || ""), /^application\/json/, `${label}: a JSON envelope, not HTML`);
    assert.equal(res.text.includes(MARK), false, `${label}: the request data was echoed`);
    assert.equal(/\bat \S+ \(|<html|<pre/i.test(res.text), false, `${label}: a stack or HTML page`);
    assert.deepEqual(JSON.parse(res.text), { ok: false, error: FIXED[status] }, `${label}: the fixed envelope`);
}

function assertNoLogLeak(label) {
    const hit = logged.find((line) => line.includes(MARK));
    assert.equal(hit, undefined, `${label}: request data reached a log`);
}

for (const route of ROUTES) {
    test(`PRE-01 ${route.label}: malformed JSON answers a fixed 400 with no echo and no log`, async () => {
        const res = await send({ method: route.method, path: route.path, token: "dev:alice", body: `{"${MARK}": ${MARK}}` });
        assertFixed(res, 400, `${route.label} malformed`);
        assertNoLogLeak(`${route.label} malformed`);
    });

    test(`PRE-02 ${route.label}: an oversized body answers a fixed 413`, async () => {
        const body = JSON.stringify({ prompt: `${MARK}${"x".repeat(2 * 1024 * 1024)}` });
        const res = await send({ method: route.method, path: route.path, token: "dev:alice", body });
        assertFixed(res, 413, `${route.label} oversized`);
        assertNoLogLeak(`${route.label} oversized`);
    });

    test(`PRE-03 ${route.label}: missing and invalid authentication answer a fixed 401`, async () => {
        assertFixed(await send({ method: route.method, path: route.path, body: route.body() }), 401, `${route.label} missing`);
        assertFixed(await send({ method: route.method, path: route.path, token: `bad-${MARK}`, body: route.body() }), 401, `${route.label} invalid`);
        assertNoLogLeak(`${route.label} 401`);
    });

    test(`PRE-04 ${route.label}: a policy denial answers a fixed 403 with no policy reason`, async () => {
        const res = await send({ method: route.method, path: route.path, token: "test-no-role", body: route.body() });
        assertFixed(res, 403, `${route.label} denied`);
        assert.equal(/role|allowlist|PORTAL_/i.test(res.text), false, `${route.label}: the policy reason was forwarded`);
    });

    test(`PRE-05 ${route.label}: an authentication exception answers a fixed 500 with no stack and no log`, async () => {
        const res = await send({ method: route.method, path: route.path, token: "test-throws", body: route.body() });
        assertFixed(res, 500, `${route.label} auth exception`);
        assertNoLogLeak(`${route.label} auth exception`);
    });
}

test("PRE-06 the other authenticated routes answer the same fixed 401/403/500", async () => {
    for (const path of ["/api/auth/me", "/api/bootstrap", "/api/sessions/s1/artifacts/a.txt/meta"]) {
        assertFixed(await send({ method: "GET", path }), 401, `${path} missing`);
        assertFixed(await send({ method: "GET", path, token: "test-no-role" }), 403, `${path} denied`);
        assertFixed(await send({ method: "GET", path, token: "test-throws" }), 500, `${path} auth exception`);
    }
    assertNoLogLeak("other routes");
});

test("PRE-07 positive controls: a valid caller still parses and authenticates on both transports", async () => {
    const me = await send({ method: "GET", path: "/api/v1/auth/me", token: "dev:alice" });
    assert.equal(me.status, 200);
    assert.equal(JSON.parse(me.text).ok, true);
    // A parsed, authenticated RPC call with no method reaches the route's own fixed validation.
    const rpc = await send({ method: "POST", path: "/api/rpc", token: "dev:alice", body: JSON.stringify({ params: {} }) });
    assert.equal(rpc.status, 400);
    assert.deepEqual(JSON.parse(rpc.text), { ok: false, error: "RPC method is required" });
    // The marker detector itself works.
    assert.ok(`{"${MARK}"}`.includes(MARK));
});

test("PRE-08 credential submit parser failures stay fixed with strict wire mode unset; legacy auth keeps its shape", async () => {
    const malformed = [
        { label: "v1 submit", path: "/api/v1/sessions/s1/identity-token/submit", body: `{"requestId":"r","action":"a","token":"${MARK}` },
        { label: "v1 submit mixed case", path: "/API/V1/Sessions/s1/Identity-Token/Submit", body: `{"requestId":"r","action":"a","token":"${MARK}` },
        { label: "v1 submit trailing slash", path: "/api/v1/sessions/s1/identity-token/submit/", body: `{"requestId":"r","action":"a","token":"${MARK}` },
        { label: "rpc submit", path: "/api/rpc", body: `{"method":"submitIdentityToken","params":{"token":"${MARK}` },
        { label: "rpc submit mixed case", path: "/API/RPC", body: `{"method":"submitIdentityToken","params":{"token":"${MARK}` },
        { label: "rpc submit trailing slash", path: "/api/rpc/", body: `{"method":"submitIdentityToken","params":{"token":"${MARK}` },
        { label: "unrouted JSON", path: "/API/NOT-A-ROUTE/", body: `{"credential":"${MARK}` },
    ];
    for (const route of malformed) {
        const res = await send({
            method: "POST", path: route.path, token: "dev:alice", body: route.body, endpoint: compatibleBase,
        });
        assertFixed(res, 400, `${route.label} malformed`);
    }
    assertNoLogLeak("credential submit parsers with strict wire mode unset");

    for (const path of ["/api/rpc", "/API/RPC", "/api/rpc/"]) {
        for (const [label, token, status, error] of [
            ["missing", undefined, 401, "Unauthorized"],
            ["invalid", `bad-${MARK}`, 401, "Unauthorized"],
            ["denied", "test-no-role", 403, "Roles present but no admin/user role matched"],
        ]) {
            const res = await send({
                method: "POST",
                path,
                token,
                body: JSON.stringify({ method: "listSessions", params: {} }),
                endpoint: compatibleBase,
            });
            assert.equal(res.status, status, `${path} ${label}: status`);
            assert.deepEqual(JSON.parse(res.text), { ok: false, error }, `${path} ${label}: legacy auth shape`);
        }
    }
});
