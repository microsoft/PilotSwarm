/**
 * Identity sessions — authentication diagnostics and the WebSocket auth boundary.
 *
 * 1. authErrorClass never returns an upstream string: recognized upstream classes map to literal labels from a
 *    closed set, everything else to one fixed fallback. The Entra and proxy providers log only that literal.
 * 2. A thrown or rejected WebSocket auth step is caught at the connection boundary: the socket is terminated with a
 *    fixed close code and reason, nothing raw is logged, and the async connection handler never leaves an
 *    unhandled rejection. Exercised through the real startServer stack and a real WebSocket client.
 *
 * Synthetic markers only. Run: node --test web/test/identity-token-ws-auth.test.mjs
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import * as jose from "jose";
import WebSocket from "ws";

const MARK = "wo_dev_24_MARK";
// The closed set of labels authErrorClass may return. Literal on purpose: this test owns the contract.
const LABELS = new Set([
    "token-expired", "token-claim-invalid", "token-signature-invalid", "token-malformed",
    "token-unsupported", "token-alg-not-allowed", "jwks-key-not-found", "jwks-invalid", "jwks-timeout", "auth-failed",
]);
const FALLBACK = "auth-failed";
const WS_FAIL = { code: 1011, reason: "Internal error" };

const web = new URL("../", import.meta.url);
const logged = [];
const rejections = [];
const savedEnv = { ...process.env };
const originals = {};
let server, port, authErrorClass;
let roleThrows = false;

function capture() {
    for (const name of ["error", "warn", "log", "info", "debug"]) {
        originals[name] = console[name];
        console[name] = (...args) => { logged.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a)))); };
    }
    originals.stderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => { logged.push([String(chunk)]); return originals.stderr(chunk, ...rest); };
}

const onRejection = (reason) => { rejections.push(reason); };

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
    ({ authErrorClass } = await import(new URL("auth/error-class.js", web)));
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {
        if (roleThrows) throw Object.assign(new Error(`role capture failed for ${MARK}`), { stack: `Error: ${MARK}\n    at role (${MARK}.js:1:1)` });
    });
    const { getAuthProvider } = await import(new URL("auth.js", web));
    const provider = getAuthProvider();
    const authenticate = provider.authenticateRequest.bind(provider);
    mock.method(provider, "authenticateRequest", (token, req) => {
        if (token === "test-throws") throw Object.assign(new Error(`provider threw for ${MARK}`), { stack: `Error: ${MARK}\n    at idp (${MARK}.js:1:1)` });
        if (token === "test-rejects") return Promise.reject(Object.assign(new Error(`provider rejected for ${MARK}`), { code: MARK }));
        return authenticate(token, req);
    });
    const { startServer } = await import(new URL("server.js", web));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    port = server.address().port;
    process.on("unhandledRejection", onRejection);
    capture();
});

after(async () => {
    for (const name of ["error", "warn", "log", "info", "debug"]) if (originals[name]) console[name] = originals[name];
    if (originals.stderr) process.stderr.write = originals.stderr;
    process.removeListener("unhandledRejection", onRejection);
    if (server) {
        await server.stopPortal();
        process.removeListener("SIGINT", server.stopPortal);
        process.removeListener("SIGTERM", server.stopPortal);
    }
    mock.restoreAll();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
});

/** Connect, and resolve with the first of: a "ready" message, a close (code, reason), or a 3 s timeout. */
function connect(path, token) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
        let done = false;
        const finish = (outcome) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.terminate(); } catch {}
            resolve(outcome);
        };
        const timer = setTimeout(() => finish({ timeout: true }), 3_000);
        ws.on("message", (raw) => {
            let message = null;
            try { message = JSON.parse(String(raw)); } catch {}
            if (message?.type === "ready") finish({ ready: true });
        });
        ws.on("close", (code, reason) => finish({ code, reason: String(reason) }));
        ws.on("error", () => finish({ error: true }));
    });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const leaked = () => logged.filter((line) => line.join(" ").includes(MARK));

// --- 1. authErrorClass: closed literal set, one fixed fallback ---------------------------------------------------

test("WS-01 a regex-shaped upstream code or name is never returned; the fixed fallback is", () => {
    for (const error of [
        Object.assign(new Error("x"), { code: MARK }),
        Object.assign(new Error("x"), { name: MARK }),
        { code: "ERR_SOMETHING_UPSTREAM" },
        { name: "TypeError" },
        { code: "constructor" }, { code: "__proto__" }, { code: "toString" }, { code: "hasOwnProperty" },
        null, undefined, "ERR_JWT_EXPIRED", 42,
    ]) {
        const label = authErrorClass(error);
        assert.equal(typeof label, "string");
        assert.equal(label, FALLBACK, `unrecognized input must map to the fallback, got ${JSON.stringify(label)}`);
    }
});

test("WS-02 recognized upstream (jose) classes map to literal labels from the closed set", () => {
    const cases = [
        [new jose.errors.JWTExpired("x", {}), "token-expired"],
        [new jose.errors.JWTClaimValidationFailed("x", {}, "nbf", "check_failed"), "token-claim-invalid"],
        [new jose.errors.JWSSignatureVerificationFailed(), "token-signature-invalid"],
        [new jose.errors.JWSInvalid("x"), "token-malformed"],
        [new jose.errors.JWTInvalid("x"), "token-malformed"],
        [new jose.errors.JOSENotSupported("x"), "token-unsupported"],
        [new jose.errors.JOSEAlgNotAllowed("x"), "token-alg-not-allowed"],
        [new jose.errors.JWKSNoMatchingKey(), "jwks-key-not-found"],
        [new jose.errors.JWKSInvalid("x"), "jwks-invalid"],
        [new jose.errors.JWKSTimeout(), "jwks-timeout"],
    ];
    for (const [error, expected] of cases) {
        const label = authErrorClass(error);
        assert.ok(LABELS.has(label), `label ${JSON.stringify(label)} is outside the closed set`);
        assert.equal(label, expected, `${error.code} must map to ${expected}`);
        assert.notEqual(label, error.code, "the upstream code string must never be returned");
    }
});

test("WS-03 the Entra provider logs only the literal label, through real jose validation", async () => {
    const saved = { t: process.env.PORTAL_AUTH_ENTRA_TENANT_ID, c: process.env.PORTAL_AUTH_ENTRA_CLIENT_ID };
    process.env.PORTAL_AUTH_ENTRA_TENANT_ID = "24242424-2424-2424-2424-242424242424";
    process.env.PORTAL_AUTH_ENTRA_CLIENT_ID = "12121212-1212-1212-1212-121212121212";
    try {
        const { createEntraAuthProvider } = await import(new URL("auth/providers/entra.js", web));
        const provider = createEntraAuthProvider();
        const start = logged.length;
        // A non-compact token fails inside jose before any key fetch: no network.
        assert.equal(await provider.authenticateRequest(`not-a-jwt-${MARK}`), null);
        const lines = logged.slice(start);
        assert.deepEqual(lines, [["[portal-auth:entra] Token validation failed:", "token-malformed"]]);
    } finally {
        for (const [key, value] of [["PORTAL_AUTH_ENTRA_TENANT_ID", saved.t], ["PORTAL_AUTH_ENTRA_CLIENT_ID", saved.c]]) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
});

test("WS-04 the proxy provider logs only the literal label, through real jose validation", async () => {
    const { createProxyAuthProvider } = await import(new URL("auth/providers/proxy.js", web));
    const provider = createProxyAuthProvider({
        env: {
            PORTAL_AUTH_PROXY_JWKS_URL: "https://127.0.0.1:1/t24/keys",
            PORTAL_AUTH_PROXY_ISSUER: "https://issuer.invalid/",
            PORTAL_AUTH_PROXY_AUDIENCE: "t24",
        },
    });
    const start = logged.length;
    const req = { headers: { "cf-access-jwt-assertion": `not-a-jwt-${MARK}` } };
    assert.equal(await provider.authenticateRequest(null, req), null);
    assert.deepEqual(logged.slice(start), [["[portal-auth:proxy] assertion validation failed:", "token-malformed"]]);
});

// --- 2. WebSocket auth at the connection boundary ----------------------------------------------------------------

for (const path of ["/api/v1/ws", "/portal-ws"]) {
    test(`WS-05 ${path}: positive control — a valid sign-in gets ready`, async () => {
        assert.deepEqual(await connect(path, "dev:alice"), { ready: true });
    });

    for (const [label, token, setup] of [
        ["a thrown auth step", "test-throws", () => {}],
        ["a rejected auth step", "test-rejects", () => {}],
        ["a throwing sign-in role capture", "dev:alice", () => { roleThrows = true; }],
    ]) {
        test(`WS-06 ${path}: ${label} closes with the fixed code and reason, no raw log, no unhandled rejection`, async () => {
            const startLog = logged.length;
            const startRejections = rejections.length;
            setup();
            try {
                const outcome = await connect(path, token);
                await settle();
                assert.deepEqual(outcome, WS_FAIL);
            } finally {
                roleThrows = false;
            }
            await settle();
            assert.equal(rejections.length - startRejections, 0, "the connection handler left an unhandled rejection");
            assert.deepEqual(logged.slice(startLog).filter((line) => line.join(" ").includes(MARK)), []);
            assert.deepEqual(leaked(), []);
        });
    }
}
