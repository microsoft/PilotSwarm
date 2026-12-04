/**
 * Identity sessions — portal token handoff.
 *
 * The owner's open tab answers an approval request with a resource token it
 * got from MSAL. The portal server validates it (aud = resource, tid = the
 * tenant, oid = the session owner, scp has the configured scope, not expired,
 * signed), seals it into an AAD-bound envelope (purpose "handoff") and writes a
 * handoff row with a TTL of at most 2 minutes. Only the identity owner reaches
 * these calls; admins and other users get NOT_FOUND. The token never reaches the
 * response, the audit or the logs.
 *
 * Run: node --test web/test/identity-token-portal.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as jose from "jose";
import { PortalRuntime } from "../runtime.js";
import { openIdentityToken } from "pilotswarm-sdk";
import {
    createFixtureKeyProvider,
    identityTokenHandoffBinding,
    FIXTURE_TENANT_ID,
    FIXTURE_CLIENT_ID,
    FIXTURE_ADO_ORGANIZATION,
    fixtureProfileEnv,
    fixturePortalEnv,
} from "../../../sdk/test/support/identity-token-fixture.mjs";

// The required profile settings (fake values); the validator reads them from the process environment.
Object.assign(process.env, fixtureProfileEnv());

process.env.PILOTSWARM_IDENTITY_SESSIONS = "1";
import { validateIdentityToken } from "../identity-token-validate.js";

const TENANT = FIXTURE_TENANT_ID;
const ADO = "499b84ac-1321-427f-aa17-267ca6975798";
const ADO_SCOPE = `${ADO}/vso.code`;
const RESOURCES = { ado: { resource: ADO, audiences: [ADO, `https://app.vssps.visualstudio.com`], scope: ADO_SCOPE } };
const ALICE = { provider: "entra", subject: "oid-alice" };
const BOB = { provider: "entra", subject: "oid-bob" };
const ADA = { provider: "entra", subject: "oid-ada" };
const DEVAL = { provider: "dev", subject: "alice" };
const as = (principal, role = "user") => ({ principal: { ...principal, tenantId: TENANT, oid: principal.subject, tid: TENANT }, authorization: { role } });
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);

const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
const OTHER = await jose.generateKeyPair("RS256");
const keyResolver = async () => publicKey;
const kp = createFixtureKeyProvider();
const CLIENT = FIXTURE_CLIENT_ID;

async function mint(claims = {}, { key = privateKey, expSeconds = 3600 } = {}) {
    const iat = Math.floor(NOW / 1000);
    const body = {
        aud: ADO, tid: TENANT, oid: ALICE.subject, scp: "vso.code", ver: "1.0",
        iss: `https://sts.windows.net/${TENANT}/`, iat, nbf: iat, exp: iat + expSeconds,
        upn: "alice@contoso.test", appid: CLIENT, ...claims,
    };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    return new jose.SignJWT(body).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(key);
}

// Sessions: ida (alice's identity tree, entra), idc (child), idd (dev-auth identity tree), m1 (managed).
const SESSIONS = {
    ida: { root: "ida", identity: ALICE },
    idc: { root: "ida", identity: ALICE },
    idd: { root: "idd", identity: DEVAL },
    m1: { root: "m1", identity: null, owner: BOB },
};
const same = (a, b) => Boolean(a && b && a.provider === b.provider && a.subject === b.subject);
const identityOf = (id) => {
    const s = SESSIONS[id];
    if (!s) return null;
    return s.identity
        ? { mode: "user", provider: s.identity.provider, subject: s.identity.subject, rootSessionId: s.root }
        : { mode: "managed", provider: null, subject: null, rootSessionId: s.root };
};

function fixture({ requests = {} } = {}) {
    const handoffs = [];
    const revokes = [];
    const audits = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.identityTokens = { keyResolver, now: () => NOW, resources: RESOURCES, keyProvider: kp, authProviderId: "entra", env: fixturePortalEnv() };
    const origAudit = runtime._recordAudit?.bind(runtime);
    runtime._recordAudit = (entry) => { audits.push(entry); return origAudit?.(entry); };
    runtime.transport = {
        getSessionAccess: async (id, viewer) => {
            const s = SESSIONS[id];
            if (!s) return null;
            const owner = s.identity ?? s.owner;
            return {
                rootSessionId: s.root, isSystem: false, systemVisibility: null, visibility: s.identity ? "private" : "shared_write",
                viewerIsOwner: same(owner, viewer), owner: { ...owner }, viewerShareAccess: null,
                identityMode: s.identity ? "user" : "managed",
                identityOwner: s.identity ? { ...s.identity } : null,
                viewerIsIdentityOwner: same(s.identity, viewer),
            };
        },
        getSessionIdentity: async (id) => identityOf(id),
        getSessionIdentities: async (ids) => new Map((ids || []).filter((id) => SESSIONS[id]).map((id) => [id, identityOf(id)])),
        recordAuthzAudit: async () => {},
        getIdentityTokenRequest: async (requestId) => (requests[requestId] ? { ...requests[requestId], requestId } : null),
        writeIdentityTokenHandoff: async (row) => { handoffs.push(row); return { ok: true }; },
        revokeIdentityTokenCache: async (row) => { revokes.push(row); return true; },
        mgmt: { getSessionIdentity: async (id) => identityOf(id) },
    };
    return { runtime, handoffs, revokes, audits };
}

const LIVE = { action: "read repos", expiresAt: Date.now() + 600_000, generation: 0 };
const REQ = {
    "r-1": { sessionId: "idc", rootSessionId: "ida", resource: "ado", owner: ALICE, status: "pending", ...LIVE },
    "r-m": { sessionId: "m1", rootSessionId: "m1", resource: "ado", owner: BOB, status: "pending", ...LIVE },
    "r-other": { sessionId: "zz", rootSessionId: "zz", resource: "ado", owner: ALICE, status: "pending", ...LIVE },
    "r-done": { sessionId: "ida", rootSessionId: "ida", resource: "ado", owner: ALICE, status: "answered", ...LIVE },
    "r-dev": { sessionId: "idd", rootSessionId: "idd", resource: "ado", owner: DEVAL, status: "pending", ...LIVE },
    "r-late": { sessionId: "idc", rootSessionId: "ida", resource: "ado", owner: ALICE, status: "pending", ...LIVE, expiresAt: Date.now() - 1 },
};

function captureConsole() {
    const lines = [];
    const saved = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) {
        saved[m] = console[m];
        console[m] = (...args) => { lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); };
    }
    return { lines, restore: () => Object.assign(console, saved) };
}

async function rejectsWith(promise, { status, code, reason } = {}) {
    let err;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, "expected a refusal");
    if (status) assert.equal(err.status, status, `status ${err.status} ${err.code}: ${err.message}`);
    if (code) assert.equal(err.code, code, err.message);
    if (reason) assert.equal(err.reason, reason, err.message);
    return err;
}

// ── validator ───────────────────────────────────────────────────────────

const vopts = (over = {}) => ({ resource: RESOURCES.ado, owner: ALICE, principal: { ...ALICE, tenantId: TENANT, oid: ALICE.subject, tid: TENANT }, keyResolver, now: () => NOW, ...over });

test("PT-01 the validator accepts a v1 and a v2 ADO token for the owner and returns its expiry", async () => {
    const v1 = await validateIdentityToken(await mint(), vopts());
    assert.equal(v1.expiresAt, NOW + 3600 * 1000);
    const v2 = await validateIdentityToken(await mint({ ver: "2.0", iss: `https://login.microsoftonline.com/${TENANT}/v2.0` }), vopts());
    assert.equal(v2.expiresAt, NOW + 3600 * 1000);
});

test("PT-02 the validator refuses wrong audience, tenant, owner, scope, expiry, signature and junk", async () => {
    const cases = [
        ["audience", await mint({ aud: "api://someone-else" })],
        ["tenant", await mint({ tid: "00000000-0000-0000-0000-000000000000" })],
        ["owner", await mint({ oid: BOB.subject })],
        ["scope", await mint({ scp: "user_impersonation" })],
        ["expired", await mint({}, { expSeconds: -60 })],
        ["signature", await mint({}, { key: OTHER.privateKey })],
        ["not-a-jwt", "not.a.jwt-at-all"],
    ];
    for (const [reason, token] of cases) {
        const err = await rejectsWith(validateIdentityToken(token, vopts()), { code: "IDENTITY_TOKEN_INVALID", reason });
        assert.ok(!String(err.message).includes(token), `${reason}: the message must not echo the token`);
    }
});

test("PT-03 the validator refuses a non-Entra owner", async () => {
    await rejectsWith(validateIdentityToken(await mint({ oid: "alice" }), vopts({ owner: DEVAL, principal: { ...DEVAL, tenantId: TENANT, oid: DEVAL.subject, tid: TENANT } })), { code: "IDENTITY_TOKEN_INVALID", reason: "owner" });
});

// ── RPCs ────────────────────────────────────────────────────────────────

test("PT-04 the owner submits a valid token: a sealed handoff row with TTL <= 2 min; the response has no token", async () => {
    const { runtime, handoffs, audits } = fixture({ requests: REQ });
    const token = await mint();
    const con = captureConsole();
    let res;
    try {
        res = await runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token }, as(ALICE));
    } finally { con.restore(); }
    assert.equal(handoffs.length, 1);
    const row = handoffs[0];
    assert.equal(row.requestId, "r-1");
    assert.equal(row.status, "approved");
    assert.ok(row.ttlMs > 0 && row.ttlMs <= 120000, `ttl ${row.ttlMs}`);
    assert.equal(row.tokenExpiresAt, NOW + 3600 * 1000);
    assert.ok(!JSON.stringify(row.envelope).includes(token));
    const binding = identityTokenHandoffBinding({ ...REQ["r-1"], requestId: "r-1" }, row.tokenExpiresAt);
    assert.equal(await openIdentityToken(kp, binding, row.envelope), token);
    for (const other of [{ rootSessionId: "idb" }, { requestId: "r-2" }, { actionHash: "x" }, { notAfter: binding.notAfter + 1 }, { generation: 1 }]) {
        await assert.rejects(openIdentityToken(kp, { ...binding, ...other }, row.envelope), /IDENTITY_TOKEN_(DECRYPT_FAILED|BINDING_INVALID)/);
    }
    for (const sink of [JSON.stringify(res ?? null), JSON.stringify(audits), con.lines.join("\n")]) {
        assert.ok(!sink.includes(token), "token leaked to a sink");
    }
});

test("PT-05 an invalid token is refused 400 IDENTITY_TOKEN_INVALID; nothing is written", async () => {
    const { runtime, handoffs } = fixture({ requests: REQ });
    const token = await mint({ oid: BOB.subject });
    const err = await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token }, as(ALICE)), { status: 400, code: "IDENTITY_TOKEN_INVALID" });
    assert.ok(!String(err.message).includes(token));
    assert.equal(handoffs.length, 0);
});

test("PT-06 other users and admins get NOT_FOUND for submit, deny and revoke", async () => {
    const { runtime, handoffs, revokes } = fixture({ requests: REQ });
    const token = await mint();
    for (const ctx of [as(BOB), as(ADA, "admin")]) {
        await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token }, ctx), { status: 404, code: "NOT_FOUND" });
        await rejectsWith(runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos" }, ctx), { status: 404, code: "NOT_FOUND" });
        await rejectsWith(runtime.call("revokeIdentityToken", { sessionId: "idc", resource: "ado" }, ctx), { status: 404, code: "NOT_FOUND" });
    }
    assert.equal(handoffs.length, 0);
    assert.equal(revokes.length, 0);
});

test("PT-07 a managed session is refused 400 IDENTITY_TOKEN_NOT_IDENTITY_TREE", async () => {
    const { runtime, handoffs } = fixture({ requests: REQ });
    await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "m1", requestId: "r-m", action: "read repos", token: await mint({ oid: BOB.subject }) }, as(BOB)), { status: 400, code: "IDENTITY_TOKEN_NOT_IDENTITY_TREE" });
    assert.equal(handoffs.length, 0);
});

test("PT-08 an unknown, foreign-tree, answered or expired request, or another action, is refused 404; nothing is written", async () => {
    const { runtime, handoffs } = fixture({ requests: REQ });
    const token = await mint();
    for (const requestId of ["r-nope", "r-other", "r-done", "r-late"]) {
        await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId, action: "read repos", token }, as(ALICE)), { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
    }
    for (const action of ["delete repos", "", undefined]) {
        await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action, token }, as(ALICE)), { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
        await rejectsWith(runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-1", action }, as(ALICE)), { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
    }
    assert.equal(handoffs.length, 0);
});

test("PT-09 a dev-auth identity owner cannot hand over a token", async () => {
    const { runtime, handoffs } = fixture({ requests: REQ });
    await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idd", requestId: "r-dev", action: "read repos", token: await mint({ oid: "alice" }) }, as(DEVAL)), { status: 400, code: "IDENTITY_TOKEN_INVALID" });
    assert.equal(handoffs.length, 0);
});

test("PT-10 deny writes a denied handoff with no envelope", async () => {
    const { runtime, handoffs } = fixture({ requests: REQ });
    await runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos" }, as(ALICE));
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].status, "denied");
    assert.equal(handoffs[0].envelope ?? null, null);
    assert.ok(handoffs[0].ttlMs <= 120000);
});

test("PT-11 revoke drops the tree's cached token for that resource", async () => {
    const { runtime, revokes } = fixture({ requests: REQ });
    const res = await runtime.call("revokeIdentityToken", { sessionId: "idc", resource: "ado" }, as(ALICE));
    assert.deepEqual(revokes, [{ rootSessionId: "ida", resource: "ado", owner: ALICE }]);
    assert.equal(res.revoked, true);
});

test("PT-12 the three RPCs are in the protocol as owner-only session writes", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    for (const name of ["submitIdentityToken", "denyIdentityToken", "revokeIdentityToken"]) {
        const op = getOperation(name);
        assert.ok(op, `${name} missing from protocol`);
        assert.equal(op.access, "session:write");
        assert.equal(op.method, "POST");
    }
});
