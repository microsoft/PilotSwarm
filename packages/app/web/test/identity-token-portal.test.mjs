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
    FIXTURE_RESOURCE_KEY,
    FIXTURE_RESOURCE,
    FIXTURE_RESOURCES_JSON,
    fixtureProfileEnv,
    fixturePortalEnv,
    fixtureKeyProviderEnv,
} from "../../../sdk/test/support/identity-token-fixture.mjs";
import { createIdentityTokenBroker, resolveIdentityTokenResources, identityTokenTargetBinding } from "pilotswarm-sdk";
import { sanitizeIdentityTokenRequestContext } from "../../../sdk/dist/identity-token-store.js";
import { identityTokenQueueRequest, sanitizeIdentityTokenApprovalEvent } from "../../ui/core/src/identity-token-prompt.js";

// The required profile settings (fake values); the validator reads them from the process environment.
Object.assign(process.env, fixtureProfileEnv());

process.env.PILOTSWARM_IDENTITY_SESSIONS = "1";
import { validateIdentityToken, identityTokenDiagnostics } from "../identity-providers/entra-portal.js";

const TENANT = FIXTURE_TENANT_ID;
const KEY = FIXTURE_RESOURCE_KEY;
const API = FIXTURE_RESOURCE;
const API_SCOPE = `${API}/.default`;
const RESOURCES = { [KEY]: { provider: "entra", key: KEY, displayName: "Example API", resource: API, audiences: [API, "https://api.example.test"], scope: API_SCOPE } };
const ALICE = { provider: "entra", subject: "oid-alice" };
const BOB = { provider: "entra", subject: "oid-bob" };
const ADA = { provider: "entra", subject: "oid-ada" };
const DEVAL = { provider: "dev", subject: "alice" };
const as = (principal, role = "user") => ({ principal: { ...principal, tenantId: TENANT, oid: principal.subject, tid: TENANT }, authorization: { role } });
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);

const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
const OTHER = await jose.generateKeyPair("RS256");
const keyResolver = async () => publicKey;
const FIXTURE_JWKS = { keys: [{ ...(await jose.exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
const diagnosticsFetchJwks = async () => FIXTURE_JWKS;
const kp = createFixtureKeyProvider();
const CLIENT = FIXTURE_CLIENT_ID;

async function mint(claims = {}, { key = privateKey, expSeconds = 3600 } = {}) {
    const iat = Math.floor(NOW / 1000);
    const body = {
        aud: API, tid: TENANT, oid: ALICE.subject, scp: "items.read items.write", ver: "1.0",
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

function fixture({ requests = {}, cacheRows = [], pendingRows = [], waitingRows = [], auditFails = false, markFails = false, resources = RESOURCES } = {}) {
    const handoffs = [];
    const waiting = waitingRows.map((r) => ({ ...r }));
    const sent = [];
    const cleared = [];
    const pendingLists = [];
    const lists = [];
    const ownerRevokes = [];
    const revokes = [];
    const audits = [];
    const sweeps = [];
    const marked = new Set();
    let swept = true;
    const bindingOf = (key) => (resources?.[key] ? identityTokenTargetBinding(resources[key]) : undefined);
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.identityTokens = { diagnosticsFetchJwks, keyResolver, now: () => NOW, resources, keyProvider: kp, authProviderId: "entra", env: fixturePortalEnv() };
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
        recordAuthzAudit: async () => { if (auditFails) throw new Error("audit store unavailable"); },
        // As the broker would: a request is bound to the target configured when it was asked, unless a test says otherwise.
        getIdentityTokenRequest: async (requestId) => (requests[requestId] ? {
            targetBinding: bindingOf(requests[requestId].resource), ...requests[requestId], requestId,
        } : null),
        writeIdentityTokenHandoff: async (row) => { handoffs.push(row); return { ok: true }; },
        getIdentityTokenStopState: async () => ({ stopped: false, generation: 0 }),
        revokeIdentityTokenCache: async (row) => { revokes.push(row); return true; },
        listOwnerIdentityTokens: async ({ owner }) => { lists.push(owner); return cacheRows.filter((r) => same(r.owner, owner)).map(({ owner: _o, ...r }) => ({ ...r })); },
        listOwnerIdentityTokenRequests: async ({ owner }) => {
            pendingLists.push(owner);
            return pendingRows.filter((r) => same(r.owner, owner))
                .map(({ owner: _o, ...r }) => ({ ...r, context: { targetBinding: bindingOf(r.resource), ...(r.context || {}) } }));
        },
        revokeIdentityTokens: async (input) => {
            ownerRevokes.push(input);
            if (markFails) return { marked: false, rootSessionIds: [] };
            marked.add(`${input.owner.provider}/${input.owner.subject}`);
            swept = false;
            return { marked: true, rootSessionIds: input.rootSessionId ? [input.rootSessionId] : [] };
        },
        sweepRevokedIdentityTokens: async (input) => { sweeps.push(input); swept = true; return { requests: 0, handoffs: 0, tokens: 0 }; },
        getOwnerIdentityTokenRevokeStatus: async ({ owner }) => {
            if (!marked.has(`${owner.provider}/${owner.subject}`)) return { state: "none" };
            return { state: swept ? "revoked" : "revoking" };
        },
        listOwnerIdentityTokenWaiting: async ({ owner }) => {
            // The revoke marker hides the flag at once (the sweep deletes it later).
            if (marked.has(`${owner.provider}/${owner.subject}`)) return [];
            return waiting.filter((r) => same(r.owner, owner)).map(({ owner: _o, ...r }) => ({ ...r }));
        },
        clearIdentityTokenWaiting: async ({ sessionId, owner }) => {
            cleared.push({ sessionId, owner });
            const i = waiting.findIndex((r) => r.sessionId === sessionId && same(r.owner, owner));
            if (i >= 0) waiting.splice(i, 1);
            return i >= 0;
        },
        sendMessage: async (sessionId, prompt) => {
            sent.push({ sessionId, prompt });
            // The woken session asks again: a fresh request with a new id.
            pendingRows.push({ ...pendingRows[0], requestId: `fresh-${sent.length}`, sessionId, owner: ALICE });
            return { ok: true };
        },
        mgmt: { getSessionIdentity: async (id) => identityOf(id) },
    };
    return { runtime, handoffs, revokes, audits, lists, ownerRevokes, pendingLists, sweeps, sent, cleared, waiting };
}

const LIVE = { action: "read repos", expiresAt: Date.now() + 600_000, generation: 0, requestedScope: API_SCOPE };
const REQ = {
    "r-1": { sessionId: "idc", rootSessionId: "ida", resource: KEY, owner: ALICE, status: "pending", ...LIVE },
    "r-m": { sessionId: "m1", rootSessionId: "m1", resource: KEY, owner: BOB, status: "pending", ...LIVE },
    "r-other": { sessionId: "zz", rootSessionId: "zz", resource: KEY, owner: ALICE, status: "pending", ...LIVE },
    "r-done": { sessionId: "ida", rootSessionId: "ida", resource: KEY, owner: ALICE, status: "answered", ...LIVE },
    "r-dev": { sessionId: "idd", rootSessionId: "idd", resource: KEY, owner: DEVAL, status: "pending", ...LIVE },
    "r-late": { sessionId: "idc", rootSessionId: "ida", resource: KEY, owner: ALICE, status: "pending", ...LIVE, expiresAt: Date.now() - 1 },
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

const vopts = (over = {}) => ({ resource: RESOURCES[KEY], owner: ALICE, principal: { ...ALICE, tenantId: TENANT, oid: ALICE.subject, tid: TENANT }, keyResolver, now: () => NOW, ...over });

test("PT-01 the validator accepts a v1 and a v2 resource token for the owner and returns its expiry", async () => {
    const v1 = await validateIdentityToken(await mint(), vopts());
    assert.equal(v1.expiresAt, NOW + 3600 * 1000);
    const v2 = await validateIdentityToken(await mint({ ver: "2.0", iss: `https://login.microsoftonline.com/${TENANT}/v2.0` }), vopts());
    assert.equal(v2.expiresAt, NOW + 3600 * 1000);
});

test("PT-02 the validator refuses wrong audience, tenant, owner, expiry, signature and junk", async () => {
    const cases = [
        ["audience", await mint({ aud: "api://someone-else" })],
        ["tenant", await mint({ tid: "00000000-0000-0000-0000-000000000000" })],
        ["owner", await mint({ oid: BOB.subject })],
        ["expired", await mint({}, { expSeconds: -60 })],
        ["signature", await new jose.SignJWT({ aud: API, tid: TENANT, oid: ALICE.subject }).setProtectedHeader({ alg: "HS256" }).sign(new Uint8Array(32))],
        ["not-a-jwt", "not.a.jwt-at-all"],
    ];
    for (const [reason, token] of cases) {
        const err = await rejectsWith(validateIdentityToken(token, vopts()), { code: "IDENTITY_TOKEN_INVALID", reason });
        assert.ok(!String(err.message).includes(token), `${reason}: the message must not echo the token`);
    }
});

test("PT-02b a first-party resource token signed with keys outside the tenant JWKS is accepted on its claims; the resource verifies the signature", async () => {
    let resolved = 0;
    const firstParty = await new jose.SignJWT({
        aud: API, tid: TENANT, oid: ALICE.subject, scp: "WorkIQAgent.Ask", ver: "1.0", appid: CLIENT,
        iss: `https://sts.windows.net/${TENANT}/`, iat: Math.floor(NOW / 1000), nbf: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 3600,
    }).setProtectedHeader({ alg: "RS256", kid: "resource-specific", nonce: "header-nonce" }).sign(OTHER.privateKey);
    const v = await validateIdentityToken(firstParty, vopts({ keyResolver: async () => { resolved++; return publicKey; } }));
    assert.equal(v.expiresAt, NOW + 3600 * 1000);
    assert.equal(resolved, 0, "the portal never fetches signing keys for a downstream token");
    // Every claim check still applies to such a token.
    await rejectsWith(validateIdentityToken(await mint({ oid: BOB.subject }, { key: OTHER.privateKey }), vopts()), { code: "IDENTITY_TOKEN_INVALID", reason: "owner" });
    await rejectsWith(validateIdentityToken(await mint({ aud: "api://other" }, { key: OTHER.privateKey }), vopts()), { code: "IDENTITY_TOKEN_INVALID", reason: "audience" });
    await rejectsWith(validateIdentityToken(await mint({ roles: ["x"] }, { key: OTHER.privateKey }), vopts()), { code: "IDENTITY_TOKEN_INVALID", reason: "app-only" });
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
        await rejectsWith(runtime.call("revokeIdentityToken", { sessionId: "idc", resource: KEY }, ctx), { status: 404, code: "NOT_FOUND" });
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
    // A non-blocking caller reads the answer on its next call, possibly hours later: the handoff lives as long as
    // its request, never longer.
    assert.ok(handoffs[0].ttlMs > 120000, `ttl ${handoffs[0].ttlMs}`);
    assert.ok(handoffs[0].ttlMs <= REQ["r-1"].expiresAt - Date.now() + 1000, `ttl ${handoffs[0].ttlMs}`);
});

test("PT-11 a one-resource revoke marks the whole tree revoked (requests and handoffs too), and says it is still revoking", async () => {
    const { runtime, revokes, ownerRevokes } = fixture({ requests: REQ });
    const res = await runtime.call("revokeIdentityToken", { sessionId: "idc", resource: KEY }, as(ALICE));
    assert.deepEqual(revokes, []);
    assert.deepEqual(ownerRevokes, [{ owner: ALICE, rootSessionId: "ida" }]);
    assert.equal(res.revoked, true);
    assert.equal(res.state, "revoking");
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

// Connected sessions: the owner's own view of the trees that hold their token.
test("PT-33 there is no per-step or per-tool grant route; the only approval is the Allow prompt", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    assert.equal(getOperation("grantWorkflowScriptTool") ?? null, null);
    const { runtime } = fixture();
    assert.equal(typeof runtime.transport.setIdentityScriptToolGrant, "undefined");
    await assert.rejects(runtime.call("grantWorkflowScriptTool", { sessionId: "idc", revision: 2, tool: "example_rest", granted: true }, as(ALICE)));
});

const CACHE_ROWS = [
    { owner: ALICE, rootSessionId: "ida", title: "Work items", resource: KEY, lastApprovedAt: NOW - 600_000, expiresAt: NOW + 3_000_000, lastServedAt: NOW - 60_000 },
    { owner: BOB, rootSessionId: "idb", title: "Bob's tree", resource: KEY, lastApprovedAt: NOW - 600_000, expiresAt: NOW + 3_000_000, lastServedAt: null },
];

test("PT-13 the owner lists only their connected sessions: times in UTC, no token, no envelope", async () => {
    const { runtime, lists } = fixture({ cacheRows: CACHE_ROWS });
    const res = await runtime.call("listIdentityTokens", {}, as(ALICE));
    assert.deepEqual(lists, [ALICE]);
    assert.equal(res.rows.length, 1);
    const [row] = res.rows;
    assert.deepEqual(row, {
        resource: KEY, sessionId: "ida", sessionShortId: "ida", sessionTitle: "Work items", resourceDisplayName: "Example API",
        lastApprovedAtUtc: new Date(NOW - 600_000).toISOString(),
        accessTokenExpiresAtUtc: new Date(NOW + 3_000_000).toISOString(), accessTokenRemainingSeconds: 3000,
        lastServedAtUtc: new Date(NOW - 60_000).toISOString(),
        credentialBrowser: {
            displayName: "Microsoft",
            revokeUrl: "https://github.com/microsoft/PilotSwarm/blob/main/docs/identity-sessions-emergency-revocation.md",
        },
        consentExpiresAtUtc: null, consentRemainingSeconds: null, revocationScope: "session-tree",
    });
    const bob = await runtime.call("listIdentityTokens", {}, as(BOB));
    assert.deepEqual(bob.rows.map((r) => r.sessionId), ["idb"]);
    assert.doesNotMatch(JSON.stringify(res), /envelope|token"|bearer/i);
});

test("PT-14 revoke all marks only the caller revoked, answers \"revoking\", starts the sweep, and reports that the audit was recorded (no audit id)", async () => {
    const { runtime, ownerRevokes, audits, sweeps } = fixture({ cacheRows: CACHE_ROWS });
    const res = await runtime.call("revokeAllIdentityTokens", {}, as(ALICE));
    assert.deepEqual(ownerRevokes, [{ owner: ALICE, rootSessionId: null }]);
    assert.deepEqual(res, { revoked: true, state: "revoking", sessionId: null, resource: null, audit: "recorded" });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sweeps, [{ owner: ALICE }]);
    const audit = audits.find((a) => a.action === "identity_token_revoked");
    assert.ok(audit, "audit missing");
    assert.equal(audit.decision, "allow");
    assert.equal(audit.actor.subject, ALICE.subject);
    assert.equal(audit.details.scope, "all");
});

test("PT-15 revoke without a resource drops every resource of that tree; another owner gets NOT_FOUND", async () => {
    const { runtime, ownerRevokes, revokes, audits } = fixture({ requests: REQ, cacheRows: CACHE_ROWS });
    await rejectsWith(runtime.call("revokeIdentityToken", { sessionId: "idc" }, as(BOB)), { status: 404, code: "NOT_FOUND" });
    assert.equal(ownerRevokes.length + revokes.length, 0);
    const res = await runtime.call("revokeIdentityToken", { sessionId: "idc" }, as(ALICE));
    assert.deepEqual(ownerRevokes, [{ owner: ALICE, rootSessionId: "ida" }]);
    assert.deepEqual(res, { revoked: true, state: "revoking", sessionId: "ida", resource: null, audit: "recorded" });
    const audit = audits.find((a) => a.action === "identity_token_revoked");
    assert.equal(audit.sessionId, "ida");
});

test("PT-16 a one-resource revoke is audited too; list and revoke-all are refused when identity sessions are off", async () => {
    const { runtime, audits } = fixture({ requests: REQ, cacheRows: CACHE_ROWS });
    const res = await runtime.call("revokeIdentityToken", { sessionId: "idc", resource: KEY }, as(ALICE));
    assert.equal(res.resource, KEY);
    assert.ok(audits.some((a) => a.action === "identity_token_revoked" && a.target === KEY));
    assert.equal(res.audit, "recorded");
    const saved = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "0";
    try {
        await rejectsWith(runtime.call("listIdentityTokens", {}, as(ALICE)), { code: "IDENTITY_SESSIONS_DISABLED" });
        await rejectsWith(runtime.call("revokeAllIdentityTokens", {}, as(ALICE)), { code: "IDENTITY_SESSIONS_DISABLED" });
    } finally {
        process.env.PILOTSWARM_IDENTITY_SESSIONS = saved;
    }
});

test("PT-17 list and revoke-all are authenticated owner-scoped routes", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    assert.deepEqual(
        ["listIdentityTokens", "revokeAllIdentityTokens"].map((n) => { const op = getOperation(n); return op && [op.access, op.method, op.path]; }),
        [["authed", "GET", "/identity-sessions/tokens"], ["authed", "POST", "/identity-sessions/tokens/revoke-all"]],
    );
});

// The owner's approval queue: every pending request in every one of the owner's trees, whatever page is open.
const PENDING_ROWS = [
    {
        owner: ALICE, requestId: "q-root", sessionId: "cron1", rootSessionId: "cron1", rootSessionTitle: "Nightly digest",
        resource: KEY, action: "Read Example API as you (example_rest GET)", agent: "generic", kind: "approval", expiresAt: NOW + 90_000,
        context: { askingSessionTitle: "Nightly digest", promptExcerpt: "Summarize my work items", toolName: "example_rest", httpMethod: "GET", httpPath: "/acct/items/me", resourceOrganization: "acct", requestedScope: API_SCOPE },
    },
    {
        owner: ALICE, requestId: "q-child", sessionId: "cron2-child", rootSessionId: "cron2", rootSessionTitle: "Hourly check",
        resource: KEY, action: "Read Example API as you (example_rest POST)", agent: "helper", kind: "approval", expiresAt: NOW + 60_000,
        context: {
            askingSessionTitle: "Query helper", parentSessionId: "cron2", parentSessionTitle: "Hourly check", promptExcerpt: "List my bugs",
            toolName: "example_rest", provider: "Example API", target: "acct", maskedCall: "POST /{account}/{project}/items/query",
            httpMethod: "POST", httpPath: "/acct/Secret/items/query", httpRoute: "/x", resourceOrganization: "acct", resourceProject: "Secret",
            requestedScope: API_SCOPE,
        },
    },
    { owner: BOB, requestId: "q-bob", sessionId: "bobroot", rootSessionId: "bobroot", rootSessionTitle: "Bob", resource: KEY, action: "x", agent: "generic", kind: "approval", expiresAt: NOW + 60_000, context: {} },
];

test("PT-18 the owner's approval queue lists pending requests from any of their trees, including a child of an unselected root, with the tool call only", async () => {
    const { runtime, pendingLists } = fixture({ pendingRows: PENDING_ROWS });
    const res = await runtime.call("listIdentityTokenRequests", {}, as(ALICE));
    assert.deepEqual(pendingLists, [ALICE]);
    assert.deepEqual(res.requests.map((r) => r.requestId), ["q-root", "q-child"]);
    const child = res.requests.find((r) => r.requestId === "q-child");
    assert.deepEqual(child, {
        requestId: "q-child", sessionId: "cron2-child", sessionShortId: "cron2-ch", rootSessionId: "cron2",
        resource: KEY, scope: API_SCOPE, action: "Read Example API as you (example_rest POST)", agent: "helper", kind: "approval",
        expiresAtUtc: new Date(NOW + 60_000).toISOString(), expiresAt: NOW + 60_000,
        toolName: "example_rest", provider: "Example API", target: "acct", maskedCall: "POST /{account}/{project}/items/query",
        targetBinding: identityTokenTargetBinding(RESOURCES[KEY]),
        credentialProvider: "entra",
        credentialBrowser: {
            displayName: "Microsoft",
            revokeUrl: "https://github.com/microsoft/PilotSwarm/blob/main/docs/identity-sessions-emergency-revocation.md",
        },
    });
    assert.doesNotMatch(JSON.stringify(res), /envelope|bearer|"token"/i);
    // Titles are read live by the page; prompt text and raw paths are never served.
    assert.doesNotMatch(JSON.stringify(res), /Title|promptExcerpt|Nightly digest|Hourly check|Query helper|List my bugs|httpPath|\/acct\/Secret|Secret|resourceProject|resourceOrganization|httpRoute|httpMethod/);
});

test("PT-URL the owner's queue serves a stored base URL and drops one that carries a query string", async () => {
    const base = "https://api.example.test/acct/Project%20Space/items/query";
    const rows = [
        { ...PENDING_ROWS[0], requestId: "q-url", context: { ...PENDING_ROWS[0].context, baseUrl: base } },
        { ...PENDING_ROWS[0], requestId: "q-query", context: { ...PENDING_ROWS[0].context, baseUrl: `${base}?api-version=7.1&sig=x` } },
    ];
    const { runtime } = fixture({ pendingRows: rows });
    const res = await runtime.call("listIdentityTokenRequests", {}, as(ALICE));
    assert.equal(res.requests.find((r) => r.requestId === "q-url").baseUrl, base);
    assert.equal(res.requests.find((r) => r.requestId === "q-query").baseUrl, undefined);
    assert.doesNotMatch(JSON.stringify(res), /sig=|api-version/);
});

test("PT-30 one bound scope end to end: the broker's event, the stored request, the owner's queue and the sign-in all use the same scope", async () => {
    // The broker creates a real request; a store that keeps what the PG store keeps.
    const rows = new Map();
    const events = [];
    let clock = NOW;
    const store = {
        getStoredToken: async () => null,
        isCurrent: async () => true,
        createRequest: async (row) => { rows.set(row.requestId, { ...row, context: sanitizeIdentityTokenRequestContext(row.context), status: "pending", generation: 0, ownerGeneration: 0 }); return { generation: 0, ownerGeneration: 0 }; },
        takeHandoff: async () => null,
        markWaiting: async () => true,
        getStop: async () => ({ stopped: false, generation: 0 }),
    };
    const brokerResources = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
    const broker = createIdentityTokenBroker({
        store, keyProvider: kp, resources: brokerResources,
        recordEvent: async (sessionId, event) => { events.push({ sessionId, ...event }); },
        now: () => clock, sleep: async (ms) => { clock += ms; }, pollMs: 1_000, approvalTimeoutMs: 3_000,
        env: fixtureKeyProviderEnv(),
    });
    await assert.rejects(() => broker.getToken({
        sessionId: "idc", rootSessionId: "ida", owner: ALICE, resourceKey: KEY, action: "read repos", agent: "generic",
        call: { toolName: "example_rest", httpMethod: "POST", httpPath: "/acct/items/query", describe: { routeTemplate: "/{account}/items/query", target: "acct", readOnly: true } },
    }), (err) => err?.code === "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    const [row] = [...rows.values()];
    const event = events.find((e) => e.sessionId === "idc");

    // The pop-up from the live event and from the owner's queue.
    const fromEvent = sanitizeIdentityTokenApprovalEvent(event).data;
    assert.match(row.context.targetBinding, /^[A-Za-z0-9_-]{43}$/, "the broker bound the request to its target");
    const { runtime, handoffs } = fixture({
        resources: brokerResources,
        pendingRows: [{ ...row, owner: ALICE, expiresAt: NOW + 60_000 }],
        requests: { [row.requestId]: {
            ...row, owner: ALICE, expiresAt: Date.now() + 600_000,
            requestedScope: row.context.requestedScope, targetBinding: row.context.targetBinding,
        } },
    });
    const [item] = (await runtime.call("listIdentityTokenRequests", {}, as(ALICE))).requests;
    const queued = identityTokenQueueRequest(item);

    const acquired = queued.scope;
    assert.equal(acquired, API_SCOPE, "the sign-in acquires the configured resource scope");
    for (const [name, value] of [["event", fromEvent.scope], ["stored", row.context.requestedScope], ["queue item", item.scope]]) {
        assert.equal(value, acquired, `${name} scope equals the acquired scope`);
    }
    // The token is checked against the bound scope; a token for it is accepted.
    const res = await runtime.call("submitIdentityToken", { sessionId: "idc", requestId: row.requestId, action: "read repos", token: await mint() }, as(ALICE));
    assert.equal(res.status, "approved");
    assert.equal(handoffs.length, 1);
});

test("PT-31 a request bound to a scope other than the one now configured is refused at sign-in; a legacy row is listed as expired", async () => {
    const bound = { ...REQ["r-1"], requestedScope: `${API}/items.read` };
    const { runtime, handoffs } = fixture({ requests: { "r-b": bound } });
    await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-b", action: "read repos", token: await mint() }, as(ALICE)),
        { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
    assert.equal(handoffs.length, 0);

    // A row written before binding is never given today's configured scope: it is listed as expired, with no scope
    // so no prompt can be shown for it.
    const { requestedScope: _bound, ...unbound } = PENDING_ROWS[1].context;
    const legacy = { ...PENDING_ROWS[1], context: unbound };
    const { runtime: r2 } = fixture({ pendingRows: [legacy] });
    const [item] = (await r2.call("listIdentityTokenRequests", {}, as(ALICE))).requests;
    assert.equal(item.expired, true);
    assert.equal(item.scope, null);
});

test("PT-32 a request with no valid bound scope fails closed: submit is refused, deny still works, the queue lists it as expired", async () => {
    const { requestedScope: _bound, ...unbound } = REQ["r-1"];
    const rows = {
        "r-missing": unbound,
        "r-empty": { ...unbound, requestedScope: "" },
        "r-blank": { ...unbound, requestedScope: "   " },
        "r-null": { ...unbound, requestedScope: null },
        "r-number": { ...unbound, requestedScope: 7 },
        "r-padded": { ...unbound, requestedScope: ` ${API_SCOPE} ` },
        "r-double": { ...unbound, requestedScope: `${API_SCOPE}  ${API_SCOPE}` },
        "r-bad": { ...unbound, requestedScope: `${API_SCOPE} bad scope!` },
        "r-named": { ...unbound, requestedScope: `${API}/items.write` },
    };
    const { runtime, handoffs } = fixture({ requests: rows });
    const token = await mint();
    for (const requestId of Object.keys(rows)) {
        await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId, action: "read repos", token }, as(ALICE)),
            { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
    }
    assert.equal(handoffs.length, 0, "no token is handed over for an unbound request");
    await runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-missing", action: "read repos" }, as(ALICE));
    assert.deepEqual(handoffs.map((h) => [h.requestId, h.status]), [["r-missing", "denied"]], "deny stays available");

    const pending = (scope) => {
        const { requestedScope: _s, ...context } = PENDING_ROWS[0].context;
        return { ...PENDING_ROWS[0], requestId: `q-${String(scope)}`, context: scope === undefined ? context : { ...context, requestedScope: scope } };
    };
    const { runtime: r2 } = fixture({ pendingRows: [pending(undefined), pending(""), pending("bad scope!"), pending(` ${API_SCOPE}`), pending(API_SCOPE)] });
    const items = (await r2.call("listIdentityTokenRequests", {}, as(ALICE))).requests;
    const live = items.filter((i) => !i.expired);
    assert.deepEqual(live.map((i) => [i.requestId, i.scope]), [[`q-${API_SCOPE}`, API_SCOPE]]);
    for (const item of items.filter((i) => i.expired)) {
        assert.equal(item.scope, null, item.requestId);
    }
    assert.equal(items.filter((i) => i.expired).length, 4);
});

test("PT-19 the approval queue is owner-scoped and refused when identity sessions are off", async () => {
    const { runtime } = fixture({ pendingRows: PENDING_ROWS });
    const bob = await runtime.call("listIdentityTokenRequests", {}, as(BOB));
    assert.deepEqual(bob.requests.map((r) => r.requestId), ["q-bob"]);
    const ada = await runtime.call("listIdentityTokenRequests", {}, as(ADA, "admin"));
    assert.deepEqual(ada.requests, [], "an admin sees only their own requests");
    const saved = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "0";
    try {
        await rejectsWith(runtime.call("listIdentityTokenRequests", {}, as(ALICE)), { code: "IDENTITY_SESSIONS_DISABLED" });
    } finally {
        process.env.PILOTSWARM_IDENTITY_SESSIONS = saved;
    }
});

test("PT-20 the approval queue is an authenticated GET route", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    const op = getOperation("listIdentityTokenRequests");
    assert.deepEqual(op && [op.access, op.method, op.path], ["authed", "GET", "/identity-sessions/token-requests"]);
});

test("PT-21 the approval queue lists each request once, even when the store returns it twice", async () => {
    const { runtime } = fixture({ pendingRows: [PENDING_ROWS[0], PENDING_ROWS[1], { ...PENDING_ROWS[0] }] });
    const res = await runtime.call("listIdentityTokenRequests", {}, as(ALICE));
    assert.deepEqual(res.requests.map((r) => r.requestId), ["q-root", "q-child"]);
});

test("PT-22 a failed audit write is reported to the caller; the revoke itself still stands", async () => {
    const { runtime, ownerRevokes } = fixture({ cacheRows: CACHE_ROWS, auditFails: true });
    const res = await runtime.call("revokeAllIdentityTokens", {}, as(ALICE));
    assert.equal(ownerRevokes.length, 1);
    assert.equal(res.revoked, true);
    assert.equal(res.audit, "failed");
    assert.equal("auditEventId" in res, false);
});

test("PT-22b F2 Medium: a revoke the store did not mark is refused, with no success and no allow audit, and no sweep", async () => {
    for (const [method, params] of [["revokeIdentityToken", { sessionId: "idc", resource: KEY }], ["revokeIdentityToken", { sessionId: "idc" }], ["revokeAllIdentityTokens", {}]]) {
        const { runtime, ownerRevokes, audits, sweeps } = fixture({ requests: REQ, cacheRows: CACHE_ROWS, markFails: true });
        let err;
        try { await runtime.call(method, params, as(ALICE)); } catch (e) { err = e; }
        assert.ok(err, `${method} must not report success`);
        assert.equal(err.code, "IDENTITY_TOKEN_REVOKE_NOT_MARKED", method);
        assert.equal(err.status, 409, method);
        assert.equal(ownerRevokes.length, 1, method);
        const revokeAudits = audits.filter((a) => a.action === "identity_token_revoked");
        assert.equal(revokeAudits.some((a) => a.decision === "allow"), false, `${method}: no allow audit`);
        assert.equal(revokeAudits.length, 1, `${method}: the refusal is audited`);
        assert.equal(revokeAudits[0].decision, "deny");
        await new Promise((r) => setImmediate(r));
        assert.equal(sweeps.length, 0, `${method}: nothing to sweep`);
    }
});

test("PT-23 revoke status is an authenticated owner-scoped GET: revoking until the sweep finishes, then revoked", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    const op = getOperation("getIdentityTokenRevokeStatus");
    assert.deepEqual(op && [op.access, op.method, op.path], ["authed", "GET", "/identity-sessions/tokens/revoke-status"]);
    const { runtime, sweeps } = fixture({ cacheRows: CACHE_ROWS });
    assert.deepEqual(await runtime.call("getIdentityTokenRevokeStatus", {}, as(ALICE)), { state: "none" });
    await runtime.call("revokeAllIdentityTokens", {}, as(ALICE));
    await new Promise((r) => setImmediate(r));
    const status = await runtime.call("getIdentityTokenRevokeStatus", {}, as(ALICE));
    assert.equal(status.state, "revoked");
    assert.ok(sweeps.length >= 1);
    assert.deepEqual(await runtime.call("getIdentityTokenRevokeStatus", {}, as(BOB)), { state: "none" });
    const saved = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "0";
    try {
        await rejectsWith(runtime.call("getIdentityTokenRevokeStatus", {}, as(ALICE)), { code: "IDENTITY_SESSIONS_DISABLED" });
    } finally {
        process.env.PILOTSWARM_IDENTITY_SESSIONS = saved;
    }
});

// ── durable wait: "Waiting on your approval" ──────────────────────────────

const WAITING_ROWS = [
    { sessionId: "idc", rootSessionId: "ida", resource: KEY, since: NOW - 300_000, owner: ALICE },
    { sessionId: "m9", rootSessionId: "m9", resource: KEY, since: NOW - 60_000, owner: BOB },
];

test("PT-24 the owner's list carries the sessions waiting on their approval (owner-bound; ids, resource and time only)", async () => {
    const { runtime } = fixture({ pendingRows: [], waitingRows: WAITING_ROWS });
    const res = await runtime.call("listIdentityTokenRequests", {}, as(ALICE));
    assert.deepEqual(res.waiting, [{
        sessionId: "idc", sessionShortId: "idc", rootSessionId: "ida", resource: KEY, sinceUtc: new Date(NOW - 300_000).toISOString(), since: NOW - 300_000,
    }]);
    const bob = await runtime.call("listIdentityTokenRequests", {}, as(BOB));
    assert.deepEqual(bob.waiting.map((w) => w.sessionId), ["m9"]);
    const ada = await runtime.call("listIdentityTokenRequests", {}, as(ADA, "admin"));
    assert.deepEqual(ada.waiting, [], "an admin sees only their own");
});

test("PT-25 a message from the owner wakes a waiting session: the flag clears and the session asks again with a fresh request", async () => {
    const { runtime, sent, cleared } = fixture({ pendingRows: [...PENDING_ROWS.filter((r) => same(r.owner, BOB))], waitingRows: WAITING_ROWS });
    await runtime.call("sendMessage", { sessionId: "idc", prompt: "Retry and ask me" }, as(ALICE));
    assert.deepEqual(sent.map((m) => m.sessionId), ["idc"]);
    assert.deepEqual(cleared, [{ sessionId: "idc", owner: ALICE }]);
    const res = await runtime.call("listIdentityTokenRequests", {}, as(ALICE));
    assert.deepEqual(res.waiting, []);
    assert.deepEqual(res.requests.map((r) => r.requestId), ["fresh-1"], "a new request, not the expired one");
    // A managed session, or one the caller does not own, never touches the flag.
    await runtime.call("sendMessage", { sessionId: "m1", prompt: "hi" }, as(BOB)).catch(() => {});
    assert.equal(cleared.length, 1);
});

test("PT-27 a failed send keeps the waiting flag, so the Retry bar stays", async () => {
    const { runtime, cleared } = fixture({ waitingRows: WAITING_ROWS });
    runtime.transport.sendMessage = async () => { throw new Error("enqueue failed"); };
    await assert.rejects(() => runtime.call("sendMessage", { sessionId: "idc", prompt: "Retry and ask me" }, as(ALICE)));
    assert.deepEqual(cleared, [], "nothing is cleared before the enqueue succeeds");
    assert.deepEqual((await runtime.call("listIdentityTokenRequests", {}, as(ALICE))).waiting.map((w) => w.sessionId), ["idc"]);
});

test("PT-10b each denial logs one fixed reason and no caller text: a code or token-like value is never logged", async () => {
    // A format-valid fake secret: letters, digits and underscores only, so a character allowlist would pass it.
    const FAKE_SECRET = "zQ9fK2mWx7Lp4RtV8nB3cY6hJ1sD5gA0_FAKECREDENTIAL";
    const cases = [
        [{ reason: "deny_button" }, "deny_button"],
        [{ reason: "signin_failed", code: "consent_required" }, "signin_failed"],
        [{ reason: "signin_failed", code: FAKE_SECRET }, "signin_failed"],
        [{ reason: FAKE_SECRET }, "unspecified"],
        [{ reason: "because I said so" }, "unspecified"],
        [{}, "unspecified"],
    ];
    for (const [why, reason] of cases) {
        const { runtime, handoffs } = fixture({ requests: REQ });
        const con = captureConsole();
        try {
            await runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", ...why }, as(ALICE));
        } finally { con.restore(); }
        assert.equal(handoffs.length, 1);
        assert.equal(handoffs[0].status, "denied");
        const lines = con.lines.filter((line) => line.includes("identity_token_denied"));
        assert.equal(lines.length, 1, JSON.stringify(why));
        assert.deepEqual(JSON.parse(lines[0]), { event: "identity_token_denied", reason, requestId: "r-1", sessionId: "idc" });
        const all = con.lines.join("\n");
        assert.ok(!all.includes(FAKE_SECRET), "the fake secret reaches no log line");
        assert.ok(!all.includes("consent_required"), "no provider code is logged");
    }
});

test("PT-26 revoke clears the waiting flag for the owner at once", async () => {
    const { runtime } = fixture({ waitingRows: WAITING_ROWS });
    assert.equal((await runtime.call("listIdentityTokenRequests", {}, as(ALICE))).waiting.length, 1);
    await runtime.call("revokeAllIdentityTokens", {}, as(ALICE));
    assert.deepEqual((await runtime.call("listIdentityTokenRequests", {}, as(ALICE))).waiting, []);
    assert.deepEqual((await runtime.call("listIdentityTokenRequests", {}, as(BOB))).waiting.map((w) => w.sessionId), ["m9"]);
});

test("PT-28 a failed submit or deny writes one warn line and one audit row with only server-verified ids, never the token", async () => {
    const { runtime, handoffs, audits } = fixture({ requests: REQ });
    const token = await mint({ aud: "api://someone-else" });
    const forged = "forged-id-\u001b[31m-not-verified";
    const con = captureConsole();
    try {
        await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token }, as(ALICE)), { status: 400, code: "IDENTITY_TOKEN_INVALID" });
        await rejectsWith(runtime.call("denyIdentityToken", { sessionId: "idc", requestId: forged, action: "read repos" }, as(ALICE)), { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
        await rejectsWith(runtime.call("denyIdentityToken", { sessionId: forged, requestId: "r-1", action: "read repos" }, as(ALICE)), { status: 404 });
    } finally { con.restore(); }
    assert.equal(handoffs.length, 0);
    const warns = con.lines.filter((line) => line.includes("identity_token_handoff_failed")).map((line) => JSON.parse(line));
    assert.deepEqual(warns.map(({ code, token: _diag, ...rest }) => rest), [
        { event: "identity_token_handoff_failed", method: "submitIdentityToken", reason: "audience", requestId: "r-1", sessionId: "idc" },
        { event: "identity_token_handoff_failed", method: "denyIdentityToken", reason: null, requestId: null, sessionId: "idc" },
        { event: "identity_token_handoff_failed", method: "denyIdentityToken", reason: null, requestId: null, sessionId: null },
    ]);
    assert.deepEqual(warns.slice(0, 2).map((w) => w.code), ["IDENTITY_TOKEN_INVALID", "IDENTITY_TOKEN_REQUEST_NOT_FOUND"]);
    const rows = audits.filter((a) => a.action === "identity_token_handoff_failed");
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => [r.sessionId ?? null, r.decision, r.details.requestId, r.details.method]), [
        ["idc", "deny", "r-1", "submitIdentityToken"],
        ["idc", "deny", null, "denyIdentityToken"],
        [null, "deny", null, "denyIdentityToken"],
    ]);
    assert.equal(rows[0].actor.subject, ALICE.subject);
    for (const sink of [JSON.stringify(audits), con.lines.join("\n")]) assert.ok(!sink.includes(token), "token leaked to a sink");
    // The failure logger's own sinks never carry an id the server did not verify.
    for (const sink of [JSON.stringify(rows), JSON.stringify(warns)]) assert.ok(!sink.includes("forged-id"), "an unverified id reached the failure log or audit");
});

const assertNoTokenBytes = (sink, token) => {
    for (const part of token.split(".")) assert.ok(!sink.includes(part), "a token segment reached the log");
    for (const k of ["upn", "oid", "\"sub\""]) assert.ok(!sink.includes(k), `claim ${k} reached the log`);
};

test("PT-29 handoff logs retain only fixed, non-credential diagnostics and never the token", async () => {
    const failing = fixture({ requests: REQ }).runtime;
    const passing = fixture({ requests: REQ }).runtime;
    const bad = await mint({ aud: "api://someone-else" });
    const good = await mint();
    const con = captureConsole();
    try {
        // The returned error carries only the allowlisted code; the reason is in the log line.
        await rejectsWith(failing.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token: bad }, as(ALICE)), { code: "IDENTITY_TOKEN_INVALID" });
        await passing.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token: good }, as(ALICE));
    } finally { con.restore(); }
    const failed = con.lines.filter((l) => l.includes("identity_token_handoff_failed")).map((l) => JSON.parse(l));
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason, "audience");
    assert.deepEqual(failed[0].token, {
        compact: true, algorithmAllowed: true, noncePresent: false, kidPresent: true,
        tenantConfigured: true, kidFound: true, signatureValid: true, failure: null,
    });
    const ok = con.lines.filter((l) => l.includes("identity_token_handoff_ok")).map((l) => JSON.parse(l));
    assert.equal(ok.length, 1);
    assert.equal(ok[0].requestId, "r-1");
    assert.equal(ok[0].token, undefined, "successful handoff needs no credential diagnostics");
    const logged = con.lines.filter((l) => l.includes("identity_token_handoff")).join("\n");
    assertNoTokenBytes(logged, bad);
    assertNoTokenBytes(logged, good);
});

test("PT-31 diagnostics expose only fixed booleans for kid, nonce and signature outcomes; they never throw or echo claims", async () => {
    const env = fixturePortalEnv();
    const iat = Math.floor(NOW / 1000);
    const claims = { aud: API, tid: TENANT, oid: ALICE.subject, scp: "WorkIQAgent.Ask", ver: "1.0", appid: CLIENT, iss: `https://sts.windows.net/${TENANT}/`, iat, nbf: iat, exp: iat + 3600 };
    const foreign = await new jose.SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "resource-specific", typ: "JWT", nonce: "n" }).sign(OTHER.privateKey);
    const d1 = await identityTokenDiagnostics(foreign, { env, fetchJwks: diagnosticsFetchJwks });
    assert.deepEqual(
        [d1.algorithmAllowed, d1.noncePresent, d1.kidPresent, d1.kidFound, d1.signatureValid],
        [true, true, true, false, false],
    );
    // The kid is in the JWKS but the bytes do not verify (as with a hashed header nonce).
    const sameKid = await new jose.SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(OTHER.privateKey);
    const d2 = await identityTokenDiagnostics(sameKid, { env, fetchJwks: diagnosticsFetchJwks });
    assert.equal(d2.kidFound, true);
    assert.equal(d2.signatureValid, false);
    const d3 = await identityTokenDiagnostics(foreign, { env, fetchJwks: async () => { throw new Error("timeout"); } });
    assert.deepEqual([d3.kidFound, d3.failure], [null, "jwks_unavailable"]);
    for (const junk of [undefined, "", "a.b", "x.y.z", 42]) {
        const d = await identityTokenDiagnostics(junk, { env, fetchJwks: diagnosticsFetchJwks });
        assert.equal(typeof d.failure, "string");
    }
    for (const d of [d1, d2, d3]) {
        assertNoTokenBytes(JSON.stringify(d), foreign);
        assert.equal(JSON.stringify(d).includes("WorkIQAgent.Ask"), false);
    }
});


// ── STOP-INTAKE: the approved write is serialized with the operator's stop ──

test("PT-32 STOP-INTAKE a stop that commits while the token is sealed: the store refuses the write, the submit answers the fixed stopped error, nothing is stored", async () => {
    const { runtime, handoffs, audits, revokes, ownerRevokes } = fixture({ requests: REQ });
    let stopReads = 0;
    runtime.transport.getIdentityTokenStopState = async () => { stopReads += 1; return { stopped: false, generation: 0 }; };
    // The store's approved write reads the stop row first in its transaction. Here the stop committed after the
    // portal's early check, so the write rolls back (no handoff, the request is not answered) and says so.
    const attempts = [];
    runtime.transport.writeIdentityTokenHandoff = async (row) => {
        attempts.push(row.status);
        throw Object.assign(new Error("Calls made as users are stopped by an administrator."), { code: "IDENTITY_TOKEN_STOPPED", status: 503 });
    };
    const token = await mint();
    const con = captureConsole();
    let err;
    try {
        err = await rejectsWith(runtime.call("submitIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos", token }, as(ALICE)),
            { status: 503, code: "IDENTITY_TOKEN_STOPPED" });
    } finally { con.restore(); }
    assert.equal(err.message, "Calls made as users are stopped by an administrator.", "the same fixed error as the early check");
    assert.equal(stopReads, 1, "the early check passed");
    assert.deepEqual(attempts, ["approved"], "the token was sealed and the write tried once");
    assert.deepEqual(handoffs, []);
    assert.deepEqual(revokes, []);
    assert.deepEqual(ownerRevokes, []);
    assert.ok(audits.some((a) => a.action === "identity_token_handoff_failed" && a.reason === "IDENTITY_TOKEN_STOPPED"));
    for (const sink of [String(err.message), JSON.stringify(audits), con.lines.join("\n")]) assert.ok(!sink.includes(token), "token leaked to a sink");

    // A deny does not read the stop and is still taken.
    runtime.transport.writeIdentityTokenHandoff = async (row) => { handoffs.push(row); return { ok: true }; };
    assert.deepEqual(await runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read repos" }, as(ALICE)),
        { ok: true, status: "denied" });
    assert.deepEqual(handoffs.map((h) => h.status), ["denied"]);
    assert.equal(stopReads, 1, "the deny did not read the stop");
});
