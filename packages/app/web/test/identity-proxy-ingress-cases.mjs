/**
 * REQ16-PROXY = A (2026-12-21): proxy authentication (auth/providers/proxy.js, PORTAL_AUTH_PROXY_MODE) does not
 * establish personSignedIn. An identity that requires a signed-in person is neither listed for nor bound by a proxy user.
 *
 * The deployment registers the default and one test identity that requires a signed-in person ("personal-fixture", an
 * owner-bound identity on the owner-token broker), from the generic registration API.
 *
 * End to end over the real HTTP ingress with the shipped proxy provider (auth/providers/proxy.js), in either mode:
 *   jwt     a signed assertion verified against a JWKS served on loopback (issuer and audience checked);
 *   header  trusted forwarded headers (PORTAL_AUTH_PROXY_TRUST_HEADERS=true).
 * Only the runtime's start and the writer are stubbed; every create that reaches the writer is recorded.
 * Shared by identity-proxy-ingress-jwt.test.mjs and identity-proxy-ingress-header.test.mjs (one server per process).
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import * as jose from "jose";
import { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy } from "pilotswarm-sdk";
import { resetIdentityRegistryForTests } from "../../../sdk/dist/identity-registry.js";

const web = new URL("../", import.meta.url);
const ISSUER = "https://proxy.example.test";
const AUDIENCE = "pilotswarm-portal-aud";
const PERSONAL = { id: "personal-fixture", label: "Personal fixture" };

/** The default and one identity that requires a signed-in person; sealed at the server's first read. */
function registerFixtureIdentities() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({
        ...PERSONAL, provider: ownerTokenBrokerProvider(),
        policy: {
            ownerBound: true, sharing: "private",
            canBind: (principal) => typeof principal?.provider === "string" && principal.provider !== ""
                && typeof principal?.subject === "string" && principal.subject !== "",
        },
    });
    declareNoInteractionPolicy();
}

export function proxyIngressCases(mode) {
    let server;
    let jwks;
    let base;
    let key;
    const writes = [];

    before(async () => {
        registerFixtureIdentities();
        for (const name of Object.keys(process.env)) {
            if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(name)) delete process.env[name];
        }
        Object.assign(process.env, {
            PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:", PORTAL_AUTH_PROVIDER: "proxy",
            PORTAL_AUTH_PROXY_MODE: mode, PORTAL_AUTHZ_DEFAULT_ROLE: "user",
        });
        if (mode === "jwt") {
            const pair = await jose.generateKeyPair("RS256");
            key = pair.privateKey;
            const publicJwk = { ...(await jose.exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
            jwks = http.createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [publicJwk] })); });
            await new Promise((resolve) => jwks.listen(0, "127.0.0.1", resolve));
            Object.assign(process.env, {
                PORTAL_AUTH_PROXY_JWKS_URL: `http://127.0.0.1:${jwks.address().port}/jwks`,
                PORTAL_AUTH_PROXY_ISSUER: ISSUER, PORTAL_AUTH_PROXY_AUDIENCE: AUDIENCE,
            });
        } else {
            process.env.PORTAL_AUTH_PROXY_TRUST_HEADERS = "true";
        }
        const { PortalRuntime } = await import(new URL("runtime.js", web));
        mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
        mock.method(PortalRuntime.prototype, "stop", async () => {});
        mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
        const { getAuthProvider } = await import(new URL("auth.js", web));
        assert.equal(getAuthProvider().id, "proxy", "the shipped proxy provider authenticates every request");
        // Nothing may reach the writer from a refused create.
        const { NodeSdkTransport } = await import("pilotswarm/host");
        for (const name of ["createSession", "createSessionForAgent", "createSessionForWorkflow"]) {
            mock.method(NodeSdkTransport.prototype, name, async (...args) => { writes.push([name, ...args]); return { sessionId: "s" }; });
        }
        const { startServer } = await import(new URL("server.js", web));
        server = await startServer({ port: 0, host: "127.0.0.1" });
        base = `http://127.0.0.1:${server.address().port}/api/v1`;
    });

    after(async () => {
        await new Promise((resolve) => server?.close(resolve));
        await new Promise((resolve) => (jwks ? jwks.close(resolve) : resolve()));
    });

    /** The proxy's identity for alice on one request: a signed assertion (jwt) or forwarded headers (header). */
    async function identityHeaders() {
        if (mode === "header") return { "x-forwarded-user": "alice-sub", "x-forwarded-email": "alice@example.test" };
        const assertion = await new jose.SignJWT({ email: "alice@example.test", roles: ["user"] })
            .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISSUER).setAudience(AUDIENCE).setSubject("alice-sub")
            .setIssuedAt().setExpirationTime("5m").sign(key);
        return { "cf-access-jwt-assertion": assertion };
    }

    async function call(method, path, body, headers = null) {
        const response = await fetch(`${base}${path}`, {
            method, headers: { ...(headers ?? await identityHeaders()), ...(body ? { "content-type": "application/json" } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    }

    const PERSONAL_CREATES = [
        ["/sessions", { identityId: PERSONAL.id }],
        ["/sessions/with-identity", { identity: PERSONAL.id }],
        ["/sessions/for-agent", { agentName: "reader", identityId: PERSONAL.id }],
        ["/sessions/for-agent/with-identity", { agentName: "reader", identity: PERSONAL.id }],
        ["/sessions/for-workflow", { ref: "pkg/wf", identityId: PERSONAL.id }],
        ["/sessions/for-workflow/with-identity", { ref: "pkg/wf", identity: PERSONAL.id }],
    ];

    test(`REQ16-PROXY (${mode}): the proxy user is authenticated, and a request without the proxy's identity is not`, async () => {
        const me = await call("GET", "/auth/me");
        assert.equal(me.status, 200, JSON.stringify(me.body));
        assert.equal(me.body?.principal?.provider, "proxy", JSON.stringify(me.body));
        const none = await call("GET", "/auth/me", null, {});
        assert.equal(none.status, 401, JSON.stringify(none.body));
    });

    test(`REQ16-PROXY (${mode}): proxy authentication does not establish personSignedIn (/auth/me)`, async () => {
        const me = await call("GET", "/auth/me");
        assert.equal(me.body?.personSignedIn, false, JSON.stringify(me.body));
    });

    test(`REQ16-PROXY (${mode}): /identities/bindable lists the default only, without the identity that requires a signed-in person`, async (t) => {
        const listed = await call("GET", "/identities/bindable");
        assert.equal(listed.status, 200, JSON.stringify(listed.body));
        const rows = listed.body?.result?.identities ?? listed.body?.identities;
        assert.ok(Array.isArray(rows), JSON.stringify(listed.body));
        assert.deepEqual(rows.map((row) => row.id), ["default"], JSON.stringify(listed.body));
        const text = JSON.stringify(listed.body);
        assert.ok(!text.includes(PERSONAL.id) && !text.includes(PERSONAL.label), `${PERSONAL.id} is absent: ${text}`);
        t.diagnostic(`bindable ${mode}: ${text}`);
    });

    test(`REQ16-PROXY (${mode}): every create naming the identity that requires a signed-in person gets the same 403 as an unknown identity, and nothing reaches the writer`, async (t) => {
        writes.length = 0;
        const unknown = await call("POST", "/sessions", { identityId: "never-registered" });
        assert.equal(unknown.status, 403, JSON.stringify(unknown.body));
        // The answer to a caller who is no signed-in person (as for a static or shared connection).
        assert.equal(unknown.body?.code, "IDENTITY_USER_AUTHENTICATION_REQUIRED", JSON.stringify(unknown.body));
        for (const [path, body] of PERSONAL_CREATES) {
            const got = await call("POST", path, body);
            assert.equal(got.status, 403, `${path} ${JSON.stringify(body)}: ${JSON.stringify(got.body)}`);
            assert.deepEqual(got.body, unknown.body, `${path} ${JSON.stringify(body)}`);
            t.diagnostic(`personal create ${mode} ${path}: ${got.status} ${JSON.stringify(got.body)}`);
        }
        assert.deepEqual(writes, [], "no refused create reached the writer");
    });

    test(`REQ16-PROXY (${mode}): a default root is created, without a person signed in`, async () => {
        for (const body of [{}, { identityId: "default" }]) {
            writes.length = 0;
            const created = await call("POST", "/sessions", body);
            assert.equal(created.status, 200, `${JSON.stringify(body)}: ${JSON.stringify(created.body)}`);
            assert.equal(writes.length, 1, JSON.stringify(body));
            const [name, opts] = [writes[0][0], writes[0].at(-1)];
            assert.equal(name, "createSession");
            assert.equal(opts.identityBindContext.personSignedIn, false, `${JSON.stringify(body)}: no person signed in`);
            assert.notEqual(opts.identityId, PERSONAL.id);
        }
    });
}
