/**
 * Identity token portal regressions.
 *
 * consent-profile:
 * - The signed-in principal must carry explicit Entra oid AND tid claims; both must match the resource token and
 *   the immutable session binding. No `sub` fallback. Principals are built by the real Entra normalizer.
 * - A token whose nbf (or iat) is in the future is refused; there is no early tolerance.
 *
 * error-and-observability:
 * - Runtime start-up and authorization for the token routes run inside the fixed error boundary: on /api/v1
 *   and /api/rpc a failure there leaves only an allowlisted code with its fixed message, else INTERNAL_ERROR.
 *
 * Synthetic tokens only; the vault is the test-only fixture.
 * Run (after the SDK build): node --test web/test/identity-token-principal-boundary.test.mjs
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import * as jose from "jose";
import {
    createFixtureKeyProvider,
    resetFixtureVault,
    FIXTURE_TENANT_ID,
    FIXTURE_CLIENT_ID,
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCE,
    FIXTURE_RESOURCES_JSON,
    fixtureProfileEnv,
    fixturePortalEnv,
} from "../../../sdk/test/support/identity-token-fixture.mjs";

// The required profile settings (fake values); the validator reads them from the process environment.
Object.assign(process.env, fixtureProfileEnv());
import * as sdk from "pilotswarm-sdk";
import { normalizeEntraPrincipal } from "../auth/normalize/entra.js";
import { validateIdentityToken } from "../identity-token-validate.js";

const resolveIdentityTokenResources = sdk.resolveIdentityTokenResources ?? (() => assert.fail("pilotswarm-sdk does not export resolveIdentityTokenResources"));

const TENANT = FIXTURE_TENANT_ID;
const OTHER_TENANT = "00000000-0000-0000-0000-0000000000aa";
const KEY = FIXTURE_RESOURCE_KEY;
const API = FIXTURE_RESOURCE;
const CLIENT = FIXTURE_CLIENT_ID;
const RESOURCES = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
const ALICE = Object.freeze({ provider: "entra", subject: "oid-alice" });
const CANARY = "t22-boundary-canary-7f3a";

const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
const keyResolver = async () => publicKey;

async function mint(claims = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const body = { aud: API, tid: TENANT, oid: ALICE.subject, scp: "items.read items.write", ver: "1.0", appid: CLIENT,
        iss: `https://sts.windows.net/${TENANT}/`, iat, nbf: iat, exp: iat + 3600, ...claims };
    for (const [k, v] of Object.entries(body)) if (v === undefined) delete body[k];
    return new jose.SignJWT(body).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(privateKey);
}

// Portal sign-in claims as Entra issues them, run through the real normalizer.
const portalClaims = (over = {}) => {
    const c = { oid: ALICE.subject, tid: TENANT, sub: "pairwise-sub-alice", preferred_username: "alice@contoso.test", name: "Alice", roles: ["user"], ...over };
    for (const [k, v] of Object.entries(c)) if (v === undefined) delete c[k];
    return c;
};
const signIn = (over) => normalizeEntraPrincipal(portalClaims(over));
const vopts = (principal) => ({ resource: RESOURCES[KEY], owner: { ...ALICE }, principal, keyResolver, now: () => Date.now() });

async function refused(promise, reason) {
    await assert.rejects(promise, (e) => {
        assert.equal(e?.code, "IDENTITY_TOKEN_INVALID");
        assert.equal(e?.reason, reason);
        return true;
    });
}

// ── consent: explicit oid AND tid, no sub fallback ─────────────────────

test("W22-C01 positive control: a real Entra principal with oid and tid that match the token and the binding is accepted", async () => {
    const principal = signIn();
    assert.ok(principal, "the normalizer accepts the sign-in");
    assert.deepEqual(Object.keys(await validateIdentityToken(await mint(), vopts(principal))), ["expiresAt"]);
});

test("W22-C02 a sign-in with only `sub` (no oid claim) is refused even when sub equals the bound oid", async () => {
    const principal = signIn({ oid: undefined, sub: ALICE.subject });
    assert.ok(principal, "the normalizer still signs the user in for the rest of the portal");
    await refused(validateIdentityToken(await mint(), vopts(principal)), "owner");
});

test("W22-C03 a sign-in with no tid claim is refused", async () => {
    const principal = signIn({ tid: undefined });
    assert.ok(principal);
    await refused(validateIdentityToken(await mint(), vopts(principal)), "owner");
});

test("W22-C04 a sign-in whose tid is not the pinned tenant is refused", async () => {
    await refused(validateIdentityToken(await mint(), vopts(signIn({ tid: OTHER_TENANT }))), "owner");
});

test("W22-C05 a valid token for a different oid than the signed-in session user is refused", async () => {
    await refused(validateIdentityToken(await mint({ oid: "oid-mallory" }), vopts(signIn())), "owner");
});

test("W22-C06 a principal object without the explicit oid/tid fields (subject/tenantId only) is refused", async () => {
    const principal = { provider: "entra", subject: ALICE.subject, tenantId: TENANT };
    await refused(validateIdentityToken(await mint(), vopts(principal)), "owner");
});

test("W22-C07 the normalizer exposes explicit oid and tid, and null when the claim is absent", () => {
    const full = signIn();
    assert.equal(full.oid, ALICE.subject);
    assert.equal(full.tid, TENANT);
    const subOnly = signIn({ oid: undefined, tid: undefined });
    assert.equal(subOnly.oid, null);
    assert.equal(subOnly.tid, null);
});

// ── consent: no early tolerance on nbf / iat ───────────────────────────

test("W22-C08 a token whose nbf is in the future is refused (no early tolerance)", async () => {
    const now = Math.floor(Date.now() / 1000);
    await refused(validateIdentityToken(await mint({ nbf: now + 10 }), vopts(signIn())), "expired");
    await refused(validateIdentityToken(await mint({ nbf: now + 2 }), vopts(signIn())), "expired");
});

test("W22-C09 a token whose iat is in the future is refused", async () => {
    const now = Math.floor(Date.now() / 1000);
    await refused(validateIdentityToken(await mint({ iat: now + 10, nbf: now - 5 }), vopts(signIn())), "expired");
});

test("W22-C10 positive control: nbf at or before now is accepted", async () => {
    const now = Math.floor(Date.now() / 1000);
    assert.ok(await validateIdentityToken(await mint({ nbf: now - 1, iat: now - 1 }), vopts(signIn())));
});

// ── the real portal: transport fakes and a loopback server ──────────────

const IDENTITY = { mode: "user", provider: "entra", subject: ALICE.subject, rootSessionId: "ida" };
const state = { startFault: null, accessFault: null, requests: new Map(), handoffs: new Map(), accessCalls: 0, runtime: null };

function transport() {
    return {
        async start() { if (state.startFault) throw state.startFault(); },
        setLiveEventWakeConnected() {},
        getSessionAccess: async (id, viewer) => {
            state.accessCalls += 1;
            if (state.accessFault) throw state.accessFault();
            return id === "ida" ? {
                rootSessionId: "ida", isSystem: false, systemVisibility: null, visibility: "private",
                viewerIsOwner: viewer?.subject === ALICE.subject, owner: { ...ALICE }, viewerShareAccess: null,
                identityMode: "user", identityOwner: { ...ALICE }, viewerIsIdentityOwner: viewer?.subject === ALICE.subject && viewer?.provider === "entra",
            } : null;
        },
        getSessionIdentity: async (id) => (id === "ida" ? { ...IDENTITY } : null),
        getSessionIdentities: async (ids) => new Map(ids.filter((i) => i === "ida").map((i) => [i, { ...IDENTITY }])),
        recordAuthzAudit: async () => {},
        getIdentityTokenRequest: async (requestId) => {
            const row = state.requests.get(requestId);
            return row ? { ...row, requestId } : null;
        },
        writeIdentityTokenHandoff: async (row) => {
            const request = state.requests.get(row.requestId);
            if (!request || request.status !== "pending") throw Object.assign(new Error("gone"), { code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
            request.status = "answered";
            state.handoffs.set(row.requestId, { status: row.status });
            return { ok: true };
        },
        revokeIdentityTokens: async () => ({ marked: true, rootSessionIds: [] }),
        mgmt: { getSessionIdentity: async (id) => (id === "ida" ? { ...IDENTITY } : null) },
    };
}

function pending(requestId) {
    state.requests.set(requestId, { sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: { ...ALICE }, action: "act", requestedScope: RESOURCES[KEY].scope,
        agent: "a", kind: "approval", status: "pending", generation: 0, expiresAt: Date.now() + 60_000 });
}

// Portal bearer → real Entra normalization of the sign-in claims.
const PORTAL_SIGN_INS = {
    "portal-session": portalClaims(),
    "portal-sub-only": portalClaims({ oid: undefined, sub: ALICE.subject }),
    "portal-no-tid": portalClaims({ tid: undefined }),
};

let startServer, PortalRuntime, server, base;
const savedEnv = { ...process.env };

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:",
        PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true", PILOTSWARM_IDENTITY_SESSIONS: "1", ...fixtureProfileEnv(),
    });
    ({ PortalRuntime } = await import("../runtime.js"));
    const realStart = PortalRuntime.prototype.start;
    // The real start(): only the transport underneath is a fake, so a start-up failure is a real one.
    mock.method(PortalRuntime.prototype, "start", async function () {
        state.runtime = this;
        if (!this.__w22) {
            this.__w22 = true;
            this.transport = transport();
            this.identityTokens = { keyResolver, now: () => Date.now(), resources: RESOURCES,
                keyProvider: createFixtureKeyProvider(), authProviderId: "entra", env: fixturePortalEnv() };
        }
        return realStart.call(this);
    });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
    const { getAuthProvider } = await import("../auth.js");
    mock.method(getAuthProvider(), "authenticateRequest", async (token) => (PORTAL_SIGN_INS[token] ? normalizeEntraPrincipal({ ...PORTAL_SIGN_INS[token] }) : null));
    ({ startServer } = await import("../server.js"));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        await server.stopPortal();
        process.removeListener("SIGINT", server.stopPortal);
        process.removeListener("SIGTERM", server.stopPortal);
    }
    mock.restoreAll();
    resetFixtureVault();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
});

async function post(path, body, bearer = "portal-session") {
    const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text), text };
}
const v1 = (op, body, bearer, session = "ida") => post(`/api/v1/sessions/${session}/identity-token/${op}`, body, bearer);
const rpc = (method, params, bearer) => post("/api/rpc", { method, params: { sessionId: "ida", ...params } }, bearer);

function assertFixed(r, { status, code, message }, label) {
    assert.equal(r.status, status, `${label}: status`);
    assert.deepEqual(Object.keys(r.body).sort(), ["error", "ok"], `${label}: envelope`);
    assert.equal(r.body.ok, false);
    assert.deepEqual(r.body.error, { code, message }, `${label}: only the fixed code and message`);
    assert.equal(r.text.includes(CANARY), false, `${label}: the upstream text leaked`);
}
const INTERNAL = { status: 500, code: "INTERNAL_ERROR", message: "Internal server error" };

function canaryError() {
    return Object.assign(new Error(`upstream ${CANARY}`), { code: `UPSTREAM_${CANARY}`, status: 418, reason: CANARY, detail: CANARY, expose: true });
}

test("W22-B01 the real submit path refuses a sub-only sign-in and one with no tid; a full sign-in is accepted", async () => {
    const token = await mint();
    for (const bearer of ["portal-sub-only", "portal-no-tid"]) {
        pending(`r-${bearer}`);
        const r = await v1("submit", { requestId: `r-${bearer}`, action: "act", token }, bearer);
        assert.equal(r.status, 400, `${bearer}: refused`);
        assert.equal(r.body.error.code, "IDENTITY_TOKEN_INVALID", bearer);
        assert.equal(state.handoffs.has(`r-${bearer}`), false, `${bearer}: nothing stored`);
    }
    pending("r-ok");
    const ok = await v1("submit", { requestId: "r-ok", action: "act", token });
    assert.equal(ok.status, 200, "positive control");
    assert.equal(state.handoffs.get("r-ok")?.status, "approved");
});

test("W22-B02 a runtime start-up failure on a token route leaves only INTERNAL_ERROR, on v1, RPC and runtime.call", async () => {
    await v1("deny", { requestId: "none", action: "act" });
    assert.ok(state.runtime, "the portal runtime is captured");
    state.startFault = canaryError;
    try {
        for (const [label, call] of [
            ["v1 submit", () => v1("submit", { requestId: "r", action: "act", token: "x" })],
            ["v1 revoke", () => v1("revoke", { resource: KEY })],
            ["rpc submit", () => rpc("submitIdentityToken", { requestId: "r", action: "act", token: "x" })],
            ["rpc deny", () => rpc("denyIdentityToken", { requestId: "r", action: "act" })],
        ]) {
            state.runtime.started = false;
            assertFixed(await call(), INTERNAL, label);
        }
        state.runtime.started = false;
        await assert.rejects(state.runtime.call("submitIdentityToken", { sessionId: "ida", requestId: "r", action: "act", token: "x" },
            { principal: signIn(), authorization: { role: "user", allowed: true } }), (e) => {
            assert.equal(e.code, "INTERNAL_ERROR");
            assert.equal(e.message, "Internal server error");
            assert.equal(e.status, 500);
            assert.equal(JSON.stringify({ ...e, m: e.message, s: e.stack }).includes(CANARY), false, "runtime.call leaked the upstream error");
            return true;
        });
    } finally {
        state.startFault = null;
        state.runtime.started = false;
    }
});

test("W22-B03 an authorization failure before the token handler leaves only INTERNAL_ERROR on v1 and RPC", async () => {
    state.accessFault = canaryError;
    const before = state.accessCalls;
    try {
        for (const [label, call] of [
            ["v1 submit", () => v1("submit", { requestId: "r", action: "act", token: "x" })],
            ["v1 deny", () => v1("deny", { requestId: "r", action: "act" })],
            ["rpc revoke", () => rpc("revokeIdentityToken", { resource: KEY })],
            ["rpc submit", () => rpc("submitIdentityToken", { requestId: "r", action: "act", token: "x" })],
        ]) {
            assertFixed(await call(), INTERNAL, label);
        }
    } finally {
        state.accessFault = null;
    }
    assert.ok(state.accessCalls > before, "the real authorization gate ran");
});

test("W22-B04 an authorization refusal carrying a known code keeps only that code's fixed message", async () => {
    state.accessFault = () => Object.assign(new Error(`owned by ${CANARY}`), { code: "NOT_FOUND", status: 404, owner: CANARY });
    try {
        for (const [label, call] of [
            ["v1", () => v1("submit", { requestId: "r", action: "act", token: "x" })],
            ["rpc", () => rpc("submitIdentityToken", { requestId: "r", action: "act", token: "x" })],
        ]) {
            assertFixed(await call(), { status: 404, code: "NOT_FOUND", message: "Session not found." }, label);
        }
    } finally {
        state.accessFault = null;
    }
});

test("W22-B05 an invalid session id on a v1 token route answers the fixed INVALID_REQUEST message", async () => {
    assertFixed(await v1("submit", { requestId: "r", action: "act", token: "x" }, "portal-session", "a..b"),
        { status: 400, code: "INVALID_REQUEST", message: "Invalid request." }, "v1 bad id");
});

test("W22-B06 positive control: an allowlisted handler code passes through with its fixed message on both transports", async () => {
    for (const [label, call] of [
        ["v1", () => v1("submit", { requestId: "missing", action: "act", token: "x" })],
        ["rpc", () => rpc("submitIdentityToken", { requestId: "missing", action: "act", token: "x" })],
    ]) {
        assertFixed(await call(), { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND", message: "No pending token request matches." }, label);
    }
});
