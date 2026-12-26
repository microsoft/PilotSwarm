/**
 * Finding 4 on real ingress: the portal server (startServer, Entra sign-in, identity sessions on) over HTTP. The Entra
 * provider's signature check is replaced by a claims table keyed by token; everything after it is the shipped code:
 * normalizeEntraPrincipal and stampClientRestriction (as entra.js calls them), requireAuth, the API router, the runtime
 * and the error bodies. Compares discovery and 403 bodies for UUID casing, an unestablished client, an unstamped
 * (non-Entra) principal, and legacy, default and conflicting selectors.
 *
 * Run: node --test test/identity-client-restriction-ingress.test.mjs
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";

const web = new URL("../", import.meta.url);
const PORTAL = "11111111-1111-1111-1111-111111111111";
const MCP = "2222aaaa-2222-2222-2222-222222222222";
const CLAIMS = {
    // A portal sign-in is a delegated token (scp); REQ16: only a delegated token from an unrestricted client is a person.
    portal: { azp: PORTAL, scp: "access_as_user" },
    "app-only": { azp: "44444444-4444-4444-4444-444444444444" },
    "mcp-lower": { azp: MCP },
    "mcp-upper": { azp: MCP.toUpperCase() },
    "mcp-appid": { appid: ` ${MCP.toUpperCase()} ` },
    "no-client": {},
    "not-a-guid": { azp: "mcp-client" },
};
let server;
let base;
const writes = [];

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:", PORTAL_AUTH_PROVIDER: "entra",
        PORTAL_AUTH_ENTRA_TENANT_ID: "00000000-0000-0000-0000-000000000001", PORTAL_AUTH_ENTRA_CLIENT_ID: PORTAL,
        PILOTSWARM_IDENTITY_SESSIONS: "1",
        // The list holds the MCP client in another casing than the tokens below.
        PORTAL_AUTH_RESTRICTED_CLIENT_IDS: `${MCP.toUpperCase()},33333333-3333-3333-3333-333333333333`,
    });
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
    mock.method(PortalRuntime.prototype, "_runAsMeWorkerFence", async () => ({ ok: true }));
    const { normalizeEntraPrincipal } = await import(new URL("auth/normalize/entra.js", web));
    const { stampClientRestriction } = await import(new URL("auth/client-restriction.js", web));
    const { getAuthProvider } = await import(new URL("auth.js", web));
    const provider = getAuthProvider();
    assert.equal(provider.id, "entra");
    mock.method(provider, "authenticateRequest", async (token) => {
        if (token === "proxy-like") return { provider: "proxy", subject: "alice-oid", email: null, displayName: null, groups: [], roles: ["user"] };
        const claims = CLAIMS[token];
        if (!claims) return null;
        const payload = { oid: "alice-oid", tid: "tenant", roles: ["user"], ...claims };
        return stampClientRestriction(normalizeEntraPrincipal(payload), payload);
    });
    // Nothing may reach the writer from a refused create.
    const { NodeSdkTransport } = await import("pilotswarm/host");
    for (const name of ["createSession", "createSessionForAgent", "createSessionForWorkflow"]) {
        mock.method(NodeSdkTransport.prototype, name, async (...args) => { writes.push([name, ...args]); return { sessionId: "s" }; });
    }
    const { startServer } = await import(new URL("server.js", web));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => { await new Promise((resolve) => server?.close(resolve)); });

async function call(token, method, path, body) {
    const response = await fetch(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
}

const RESTRICTED = ["mcp-lower", "mcp-upper", "mcp-appid", "no-client", "not-a-guid", "proxy-like"];

test("RQ16-I1 discovery over real ingress: an app-only service token (roles, no scp) sees what a restricted client sees", async () => {
    const restricted = await call("mcp-lower", "GET", "/identities/bindable");
    const service = await call("app-only", "GET", "/identities/bindable");
    assert.equal(service.status, 200, JSON.stringify(service.body));
    assert.deepEqual(service.body, restricted.body);
    assert.doesNotMatch(JSON.stringify(service.body), /"user"|As Me/);
});

test("RC-I1 discovery: every restricted or unestablished client gets the same body, with no trace of the owner-bound identity", async () => {
    const shown = await call("portal", "GET", "/identities/bindable");
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    const all = JSON.stringify(shown.body);
    assert.match(all, /"user"/, "the portal client sees the owner-bound identity");
    const bodies = [];
    for (const token of RESTRICTED) {
        const got = await call(token, "GET", "/identities/bindable");
        assert.equal(got.status, 200, token);
        assert.doesNotMatch(JSON.stringify(got.body), /"user"|As Me|BIND_SETUP/, token);
        bodies.push(JSON.stringify(got.body));
    }
    assert.equal(new Set(bodies).size, 1, "identical bodies, whatever the casing or the reason");
});

test("RC-I2 create: the unknown-identity 403 body for explicit, legacy, default-resolving and conflicting selectors on every create route", async () => {
    const unknown = await call("mcp-upper", "POST", "/sessions", { identityId: "never-registered" });
    assert.equal(unknown.status, 403, JSON.stringify(unknown.body));
    for (const token of RESTRICTED) {
        for (const [path, body] of [
            ["/sessions", { identityId: "user" }],
            ["/sessions/with-identity", { identity: "user" }],
            ["/sessions/for-agent/with-identity", { agentName: "reader", identity: "user" }],
            ["/sessions/for-agent", { agentName: "reader", identityId: "user" }],
            ["/sessions/for-workflow/with-identity", { ref: "pkg/wf", identity: "user" }],
            ["/sessions/for-workflow", { ref: "pkg/wf", identityId: "user" }],
        ]) {
            const got = await call(token, "POST", path, body);
            assert.equal(got.status, 403, `${token} ${path} ${JSON.stringify(body)}: ${JSON.stringify(got.body)}`);
            assert.deepEqual(got.body, unknown.body, `${token} ${path} ${JSON.stringify(body)}`);
        }
    }
    // START-ID: a conflicting or retired selector is decided on the input alone (refusal-order step 2): the complete fixed
    // 400 body, the same for every caller (restricted, service and a signed-in person), before the connection class.
    const CONFLICT = { ok: false, code: "IDENTITY_SELECTOR_CONFLICT", error: "Multiple identity selectors were supplied.", fix: "Send identity alone." };
    const RETIRED = { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "identityMode is not supported.", fix: "Send identity instead." };
    for (const [path, body, expected] of [
        ["/sessions/with-identity", { identity: "default", identityId: "user" }, CONFLICT],
        ["/sessions/for-agent/with-identity", { agentName: "reader", identity: "user", identityId: "user" }, CONFLICT],
        ["/sessions/for-workflow/with-identity", { ref: "pkg/wf", identity: "user", identityId: "default" }, CONFLICT],
        ["/sessions", { identityId: "default", identityMode: "user" }, RETIRED],
        ["/sessions/for-agent", { agentName: "reader", identityMode: "user" }, RETIRED],
        ["/sessions/for-workflow", { ref: "pkg/wf", identityMode: "default" }, RETIRED],
    ]) {
        for (const token of [...RESTRICTED, "app-only", "portal"]) {
            const got = await call(token, "POST", path, body);
            assert.equal(got.status, 400, `${token} ${path} ${JSON.stringify(body)}: ${JSON.stringify(got.body)}`);
            assert.deepEqual(got.body, expected, `${token} ${path} ${JSON.stringify(body)}`);
        }
    }
    assert.deepEqual(writes, [], "no refused create reached the writer");
});

test("RQ16-I2 a header claiming a signed-in person is ignored: discovery, the stored record and the As Me create follow the verified token only", async () => {
    const claimPerson = {
        "x-pilotswarm-person-signed-in": "true",
        "x-pilotswarm-personal": "1",
        "x-person-signed-in": "true",
        "x-ms-client-principal": Buffer.from(JSON.stringify({ userId: "alice-oid", identityProvider: "aad", userRoles: ["user"] })).toString("base64"),
    };
    const send = async (token, method, path, body) => {
        const response = await fetch(`${base}${path}`, {
            method, headers: { authorization: `Bearer ${token}`, ...claimPerson, ...(body ? { "content-type": "application/json" } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
    const restricted = await call("mcp-lower", "GET", "/identities/bindable");
    for (const token of ["app-only", "mcp-lower", "no-client"]) {
        assert.deepEqual((await send(token, "GET", "/identities/bindable")).body, restricted.body, token);
    }
    writes.length = 0;
    const created = await send("app-only", "POST", "/sessions", { identityId: "default", personSignedIn: true });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].at(-1).identityBindContext.personSignedIn, false, "the stored record says no person");
    const unknown = await call("app-only", "POST", "/sessions", { identityId: "never-registered" });
    const asMe = await send("app-only", "POST", "/sessions", { identityId: "user" });
    assert.equal(asMe.status, 403);
    assert.deepEqual(asMe.body, unknown.body, "the As Me create is the unknown-identity 403");
    assert.equal(writes.length, 1, "nothing more was written");
});

// ─── REQ16 section M: a static or shared connection downgrades itself; the server honours it only to restrict ──────

async function sendWith(token, method, path, body, headers) {
    const response = await fetch(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, ...headers, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
}

test("RQ16-M2 /auth/me reports personSignedIn from the verified token: a person yes; app-only, restricted, no client and proxy no", async () => {
    assert.equal((await call("portal", "GET", "/auth/me")).body?.personSignedIn, true);
    for (const token of ["app-only", ...RESTRICTED]) {
        assert.equal((await call(token, "GET", "/auth/me")).body?.personSignedIn, false, token);
    }
});

test("RQ16-M3 the same delegated claims over a static connection (x-pilotswarm-non-personal) are no person: no As Me listed or created, and an ordinary root is not marked personal", async () => {
    const restricted = await call("mcp-lower", "GET", "/identities/bindable");
    const unknown = await call("app-only", "POST", "/sessions", { identityId: "never-registered" });
    const personal = await call("portal", "GET", "/identities/bindable");
    assert.match(JSON.stringify(personal.body), /"user"/, "the personal path lists As Me");
    for (const value of ["1", "0", "false", "no"]) {
        const headers = { "x-pilotswarm-non-personal": value };
        assert.equal((await sendWith("portal", "GET", "/auth/me", null, headers)).body?.personSignedIn, false, value);
        assert.deepEqual((await sendWith("portal", "GET", "/identities/bindable", null, headers)).body, restricted.body, value);
        writes.length = 0;
        const ordinary = await sendWith("portal", "POST", "/sessions", { identityId: "default" }, headers);
        assert.equal(ordinary.status, 200, JSON.stringify(ordinary.body));
        assert.equal(writes.at(-1).at(-1).identityBindContext.personSignedIn, false, `${value}: the ordinary root is not personal`);
        const asMe = await sendWith("portal", "POST", "/sessions", { identityId: "user" }, headers);
        assert.equal(asMe.status, 403, value);
        assert.deepEqual(asMe.body, unknown.body, value);
        assert.equal(writes.length, 1, `${value}: the refused As Me create wrote nothing`);
    }
    // Without the header the personal path is unchanged.
    writes.length = 0;
    await call("portal", "POST", "/sessions", { identityId: "default" });
    assert.equal(writes.at(-1).at(-1).identityBindContext.personSignedIn, true);
});

test("RQ16-M3 the downgrade never upgrades: an app-only or restricted caller with or without it stays no person", async () => {
    for (const token of ["app-only", "mcp-lower", "no-client"]) {
        for (const headers of [{}, { "x-pilotswarm-non-personal": "1" }, { "x-pilotswarm-non-personal": "personal" }]) {
            assert.equal((await sendWith(token, "GET", "/auth/me", null, headers)).body?.personSignedIn, false, `${token} ${JSON.stringify(headers)}`);
        }
    }
});
