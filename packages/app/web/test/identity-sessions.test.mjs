/**
 * Identity sessions — portal runtime isolation (failing-first).
 *
 * An identity session (snapshot.identityMode === "user") is reachable only by
 * its identity owner: other users AND admins get NOT_FOUND, even with
 * ownership enforcement off (dark launch). Nobody, the owner included, can
 * share it. Lists, facts and public canvas links never leak it.
 *
 * Run: node --test web/test/identity-sessions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PortalRuntime } from "../runtime.js";
import { sessionIdentityFeatures } from "pilotswarm-sdk";
import { stampTrustedInteractiveClient } from "../auth/client-restriction.js";
import { useRunAsMeRegistry, withIdentityRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import { registerIdentity, declareNoInteractionPolicy, resetIdentityRegistryForTests, ambientProvider, ownerTokenBrokerProvider } from "../../../sdk/dist/identity-registry.js";

const ALICE = { provider: "dev", subject: "alice" };
const BOB = { provider: "dev", subject: "bob" };
const CAROL = { provider: "dev", subject: "carol" };
// The portal's interactive callers, as the dev provider records them (an Entra caller records its verified client).
const as = (principal, role = "user") => ({ principal: stampTrustedInteractiveClient({ ...principal }), authorization: { role } });
const alice = as(ALICE);
const bob = as(BOB);
const admin = as(CAROL, "admin");

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

// ida/ida-child: alice's identity tree. idb: bob's identity root. m1: managed, shared_write.
const SESSIONS = {
    "ida": { root: "ida", identity: ALICE, owner: ALICE, visibility: "private" },
    "ida-child": { root: "ida", identity: ALICE, owner: ALICE, visibility: "private" },
    "idb": { root: "idb", identity: BOB, owner: BOB, visibility: "private" },
    "m1": { root: "m1", identity: null, owner: BOB, visibility: "shared_write" },
};
const same = (a, b) => Boolean(a && b && a.provider === b.provider && a.subject === b.subject);
const identityOf = (id) => {
    const s = SESSIONS[id];
    if (!s) return null;
    // Each row names its identity and provider pin (user: the owner-token broker; default: ambient).
    return s.identity
        ? { mode: "user", provider: s.identity.provider, subject: s.identity.subject, rootSessionId: s.root, identity: "user", binding: "owner-token-broker" }
        : { mode: "default", provider: null, subject: null, rootSessionId: s.root, identity: "default", binding: "ambient" };
};
const rowOf = (id) => {
    const s = SESSIONS[id];
    return {
        sessionId: id, rootSessionId: s.root, parentSessionId: id === "ida-child" ? "ida" : null, state: "idle",
        owner: { ...s.owner }, visibility: s.visibility, isSystem: false,
        identityMode: s.identity ? "user" : "default",
        identityId: s.identity ? "user" : "default",
        identityBinding: s.identity ? "owner-token-broker" : "ambient",
        identity: s.identity ? { ...s.identity } : null,
        identityOwner: s.identity ? { ...s.identity } : null,
    };
};
const fact = (key, sessionId) => ({
    key, value: key, sessionId, shared: !sessionId, tags: [],
    scopeKey: sessionId ? `session:${sessionId}:${key}` : `shared:${key}`,
});
const FACTS = [fact("fa", "ida"), fact("fac", "ida-child"), fact("fb", "idb"), fact("fm", "m1"), fact("fs", null)];

function fixture() {
    const calls = [];
    const hit = (name, ...args) => calls.push([name, ...args]);
    const identities = async (ids) => new Map((ids || []).filter((id) => SESSIONS[id]).map((id) => [id, identityOf(id)]));
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.transport = {
        getSessionAccess: async (id, viewer) => {
            const s = SESSIONS[id];
            if (!s) return null;
            return {
                rootSessionId: s.root, isSystem: false, systemVisibility: null, visibility: s.visibility,
                viewerIsOwner: same(s.owner, viewer), owner: { ...s.owner }, viewerShareAccess: null,
                identityMode: s.identity ? "user" : "default",
                identityOwner: s.identity ? { ...s.identity } : null,
                viewerIsIdentityOwner: same(s.identity, viewer),
            };
        },
        getSessionIdentity: async (id) => identityOf(id),
        getSessionIdentities: identities,
        // As the SDK transport resolves it: the stored identity under its pin, in this process's registry.
        getSessionIdentityFeatures: async (id) => sessionIdentityFeatures(identityOf(id)),
        recordAuthzAudit: async () => {},
        sendMessage: async (...a) => { hit("sendMessage", ...a); return { ok: true }; },
        getSessionEvents: async (...a) => { hit("getSessionEvents", ...a); return []; },
        setSessionVisibility: async (...a) => { hit("setSessionVisibility", ...a); },
        grantSessionShare: async (...a) => { hit("grantSessionShare", ...a); },
        revokeSessionShare: async (...a) => { hit("revokeSessionShare", ...a); },
        readFacts: async (...a) => { hit("readFacts", ...a); return { count: FACTS.length, facts: FACTS.map((f) => ({ ...f })) }; },
        searchFacts: async (...a) => { hit("searchFacts", ...a); return { count: FACTS.length, mode: "lexical", facts: FACTS.map((f) => ({ ...f, score: 1 })) }; },
        similarFacts: async (...a) => { hit("similarFacts", ...a); return { count: FACTS.length, mode: "semantic", facts: FACTS.map((f) => ({ ...f, score: 1 })) }; },
        listArtifacts: async (...a) => { hit("listArtifacts", ...a); return []; },
        downloadArtifact: async (...a) => { hit("downloadArtifact", ...a); return "x"; },
        downloadArtifactBinary: async (...a) => { hit("downloadArtifactBinary", ...a); return { body: Buffer.from("<html></html>") }; },
        getArtifactMetadata: async (...a) => { hit("getArtifactMetadata", ...a); return null; },
        readArtifactBase64: async (...a) => { hit("readArtifactBase64", ...a); return null; },
        resolveCanvasShareTokenHash: async () => ({ sessionId: runtime.__tokenSession, slot: 1 }),
        createSession: async (opts) => { hit("createSession", opts); return { sessionId: "new-1", ...(opts?.identityId ? { identityId: opts.identityId } : {}) }; },
        createSessionForWorkflow: async (ref, opts) => { hit("createSessionForWorkflow", ref, opts); return { sessionId: "new-wf" }; },
        mgmt: {
            getSession: async (id) => { hit("getSession", id); return SESSIONS[id] ? rowOf(id) : null; },
            getSessionIdentity: async (id) => identityOf(id),
            getSessionIdentities: identities,
            listSessions: async () => Object.keys(SESSIONS).map(rowOf),
            listSessionsVisible: async () => Object.keys(SESSIONS).map(rowOf),
            listSessionsPage: async () => ({ sessions: Object.keys(SESSIONS).map(rowOf), hasMore: false }),
            listSessionGroups: async () => [],
        },
    };
    const called = (name) => calls.filter(([n]) => n === name);
    return { runtime, calls, called };
}

const notFound = (err) => {
    assert.equal(err.status, 404, `expected 404, got ${err.status} ${err.code}: ${err.message}`);
    assert.equal(err.code, "NOT_FOUND");
    return true;
};
const idsOf = (rows) => (Array.isArray(rows) ? rows : rows?.sessions ?? []).map((r) => r.sessionId).sort();
const factSessions = (res) => (res?.facts ?? []).map((f) => f.sessionId);

test("P01 sendMessage to someone else's identity session is NOT_FOUND", async () => {
    const { runtime, called } = fixture();
    for (const sessionId of ["ida", "ida-child"]) {
        await assert.rejects(runtime.call("sendMessage", { sessionId, prompt: "hi" }, bob), notFound);
    }
    assert.equal(called("sendMessage").length, 0);
});

test("P02 getSession / getSessionEvents by another user are NOT_FOUND", async () => {
    const { runtime, called } = fixture();
    await assert.rejects(runtime.call("getSession", { sessionId: "ida" }, bob), notFound);
    await assert.rejects(runtime.call("getSessionEvents", { sessionId: "ida-child" }, bob), notFound);
    assert.equal(called("getSession").length + called("getSessionEvents").length, 0);
});

test("P03 admins are denied too, even with ownership enforcement off", async () => {
    const { runtime, called } = fixture();
    assert.equal(runtime.authz.enforce, false);
    await assert.rejects(runtime.call("sendMessage", { sessionId: "ida", prompt: "hi" }, admin), notFound);
    await assert.rejects(runtime.call("getSession", { sessionId: "ida" }, admin), notFound);
    await assert.rejects(runtime.call("getSessionEvents", { sessionId: "ida" }, admin), notFound);
    assert.equal(called("sendMessage").length + called("getSession").length + called("getSessionEvents").length, 0);
    // Managed sessions keep their normal (dark-launch) behavior.
    await runtime.call("getSession", { sessionId: "m1" }, admin);
});

test("P03b the fleet audit names no private-identity session of another owner; asking for one is NOT_FOUND", async () => {
    const { runtime } = fixture();
    const entry = (auditId, action, sessionId) => ({ auditId, action, sessionId, actorSubject: "x", target: "t", decision: "allow", details: { scope: "session-tree" } });
    const rows = [entry(1, "identity_token_revoked", "ida"), entry(2, "identity_token_revoked", "deleted"), entry(3, "getSessionEvents", "m1"),
        entry(4, "getSessionEvents", "deleted"), entry(5, "signIn", null)];
    runtime.transport.listAuthzAudit = async () => rows.map((row) => ({ ...row }));
    const seen = await runtime.call("listAuthzAudit", {}, admin);
    assert.deepEqual(seen.map((row) => [row.auditId, row.sessionId, row.target]), [[1, null, null], [2, null, null], [3, "m1", "t"], [4, "deleted", "t"], [5, null, "t"]]);
    assert.deepEqual([seen[0].details, seen[0].actorSubject], [{}, "x"]);
    await assert.rejects(runtime.call("listAuthzAudit", { sessionId: "ida" }, admin), notFound);
    assert.equal((await runtime.call("listAuthzAudit", { sessionId: "ida" }, alice))[0].sessionId, "ida", "the owner sees its own");
});

test("P04 the identity owner reads and sends", async () => {
    const { runtime, called } = fixture();
    await runtime.call("sendMessage", { sessionId: "ida", prompt: "hi" }, alice);
    await runtime.call("getSession", { sessionId: "ida-child" }, alice);
    await runtime.call("getSessionEvents", { sessionId: "ida" }, alice);
    assert.equal(called("sendMessage").length, 1);
    assert.equal(called("getSession").length, 1);
    assert.equal(called("getSessionEvents").length, 1);
});

test("P05 nobody can share an identity session, its owner included", async () => {
    const { runtime, called } = fixture();
    const refused = (err) => {
        assert.equal(err.status, 403, `expected 403, got ${err.status} ${err.code}`);
        assert.match(err.message, /shar/i);
        return true;
    };
    await assert.rejects(runtime.call("setSessionVisibility", { sessionId: "ida", visibility: "shared_read" }, alice), refused);
    await assert.rejects(runtime.call("grantSessionShare", { sessionId: "ida-child", user: BOB, access: "read" }, alice), refused);
    await assert.rejects(runtime.call("grantSessionShare", { sessionId: "ida", user: BOB, access: "write" }, admin));
    assert.equal(called("setSessionVisibility").length + called("grantSessionShare").length, 0);
});

test("P06 listSessions / listSessionsPage hide identity rows from everyone but their owner", async () => {
    const { runtime } = fixture();
    for (const method of ["listSessions", "listSessionsPage"]) {
        assert.deepEqual(idsOf(await runtime.call(method, { limit: 50 }, admin)), ["m1"], `${method} admin`);
        assert.deepEqual(idsOf(await runtime.call(method, { limit: 50 }, bob)), ["idb", "m1"], `${method} bob`);
        assert.deepEqual(idsOf(await runtime.call(method, { limit: 50 }, alice)), ["ida", "ida-child", "m1"], `${method} alice`);
    }
});

test("P08 a public canvas link to an identity session resolves to null", async () => {
    const { runtime, called } = fixture();
    runtime.__tokenSession = "ida";
    assert.equal(await runtime.resolveCanvasShareToken("tok-identity"), null);
    assert.equal(await runtime.getCanvasShareDoc("tok-identity"), null);
    assert.equal(called("downloadArtifactBinary").length, 0);
    runtime.__tokenSession = "m1";
    assert.deepEqual(await runtime.resolveCanvasShareToken("tok-managed"), { sessionId: "m1", slot: 1 });
});

test("P09 WebSocket subscribe is denied to non-owners (admin included)", async () => {
    const { runtime } = fixture();
    await assert.rejects(runtime.authorizeSessionSubscribe("ida", bob), notFound);
    await assert.rejects(runtime.authorizeSessionSubscribe("ida-child", admin), notFound);
    await runtime.authorizeSessionSubscribe("ida", alice);
});

test("P09b a person the session is shared with reads its events without the owner's sign-in requests; ownership switch off", async () => {
    const { runtime } = fixture();
    const request = { seq: 2, eventType: "identity.token_approval_requested", data: { requestId: "r-1", resource: "code", maskedCall: "GET /x" } };
    const rows = [{ seq: 1, eventType: "assistant.message", data: { content: "hi" } }, request];
    runtime.transport.getSessionEvents = async () => rows;
    runtime.transport.getSessionEventsBefore = async () => rows;
    const access = runtime.transport.getSessionAccess;
    let share = "read";
    runtime.transport.getSessionAccess = async (id, viewer) => ({ ...(await access(id, viewer)), sharing: "allowed", viewerShareAccess: same(BOB, viewer) ? share : null });
    for (const [method, params] of [["getSessionEvents", {}], ["getSessionEventsBefore", { beforeSeq: 9 }]]) {
        assert.deepEqual(await runtime.call(method, { sessionId: "ida", ...params }, bob), [rows[0], { ...request, data: {} }], method);
        assert.deepEqual(await runtime.call(method, { sessionId: "ida", ...params }, alice), rows, method);
        await assert.rejects(runtime.call(method, { sessionId: "ida", ...params }, admin), notFound);
    }
    const live = await runtime.authorizeSessionSubscribe("ida", bob);
    assert.deepEqual([live.ownerBound, live.showEvent(request).data, live.showEvent(rows[0])], [true, {}, rows[0]]);
    assert.equal((await runtime.authorizeSessionSubscribe("ida", alice)).showEvent(request), request);
    share = null;
    await assert.rejects(runtime.authorizeSessionSubscribe("ida", bob), notFound, "the check an open socket repeats");
});

test("P09c the kept events of a deleted identity session are its owner's; ownership switch off", async () => {
    const { runtime, called } = fixture();
    const lookup = runtime.transport.getSessionIdentities;
    runtime.transport.getSessionIdentities = async (ids, opts) => (opts?.includeDeleted ? new Map(ids.map((id) => [id, identityOf(id === "deleted-ida" ? "ida" : "m1")])) : lookup(ids));
    for (const who of [bob, admin]) await assert.rejects(runtime.call("getSessionEvents", { sessionId: "deleted-ida" }, who), notFound);
    assert.equal(called("getSessionEvents").length, 0);
    await runtime.call("getSessionEvents", { sessionId: "deleted-ida" }, alice);
    await runtime.call("getSessionEvents", { sessionId: "deleted-m1" }, bob);
    assert.equal(called("getSessionEvents").length, 2);
});

test("P10 artifact list/read/download are denied to non-owners", async () => {
    const { runtime, called } = fixture();
    for (const [method, params] of [
        ["listArtifacts", { sessionId: "ida" }],
        ["downloadArtifact", { sessionId: "ida", filename: "a.md" }],
        ["getArtifactMetadata", { sessionId: "ida", filename: "a.md" }],
        ["readArtifactBase64", { sessionId: "ida-child", filename: "a.png" }],
    ]) {
        await assert.rejects(runtime.call(method, params, bob), notFound, `${method} bob`);
        await assert.rejects(runtime.call(method, params, admin), notFound, `${method} admin`);
    }
    await assert.rejects(runtime.downloadArtifact("ida", "a.md", bob), notFound);
    await assert.rejects(runtime.downloadArtifactBinary("ida", "a.md", admin), notFound);
    await assert.rejects(runtime.getArtifactMetadata("ida", "a.md", bob), notFound);
    for (const name of ["listArtifacts", "downloadArtifact", "downloadArtifactBinary", "getArtifactMetadata", "readArtifactBase64"]) {
        assert.equal(called(name).length, 0, `${name} reached the transport`);
    }
    await runtime.call("listArtifacts", { sessionId: "ida" }, alice);
    assert.equal(called("listArtifacts").length, 1);
});

test("P11 createSession identityMode=user takes the owner from auth, never params; needs a principal", async () => {
    const { runtime, called } = fixture();
    // START-ID: owner overrides in the request are refused before any write; the owner comes from auth only.
    await assert.rejects(runtime.call("createSessionWithIdentity", {
        model: "m", identity: "user", owner: { provider: "dev", subject: "mallory" }, subject: "mallory", provider: "evil",
    }, alice), (err) => err.status === 400 && err.code === "IDENTITY_SELECTOR_INVALID");
    assert.equal(called("createSession").length, 0);
    await runtime.call("createSessionWithIdentity", { model: "m", identity: "user", visibility: "shared_write" }, alice);
    const [[, opts]] = called("createSession");
    assert.equal(opts.identityId, "user");
    assert.equal(opts.owner.provider, ALICE.provider);
    assert.equal(opts.owner.subject, ALICE.subject);
    assert.equal(opts.visibility, "private");

    for (const auth of [null, { authorization: { role: "anonymous" } }, { principal: {}, authorization: { role: "user" } }]) {
        await assert.rejects(runtime.call("createSessionWithIdentity", { model: "m", identity: "user" }, auth), (err) => {
            assert.ok([401, 403].includes(err.status), `expected 401/403, got ${err.status} ${err.code}: ${err.message}`);
            return true;
        });
    }
    assert.equal(called("createSession").length, 1);
});

test("P12 createSessionForWorkflow from someone else's identity session is NOT_FOUND", async () => {
    const { runtime, called } = fixture();
    await assert.rejects(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", originatingSessionId: "ida" }, bob), notFound);
    await assert.rejects(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", originatingSessionId: "ida-child" }, admin), notFound);
    assert.equal(called("createSessionForWorkflow").length, 0);
    await runtime.call("createSessionForWorkflow", { ref: "pkg/wf", originatingSessionId: "ida" }, alice);
    assert.equal(called("createSessionForWorkflow").length, 1);
});

// ─── Regressions: incompatible transports and stale public links ──────────────

const incompatible = (err) => {
    assert.equal(err.status, 503, `expected 503, got ${err.status} ${err.code}: ${err.message}`);
    assert.equal(err.code, "IDENTITY_TRANSPORT_INCOMPATIBLE");
    return true;
};

test("P13 a transport that cannot report identities is refused for every session call, nobody excepted", async () => {
    const legacy = fixture();
    delete legacy.runtime.transport.getSessionAccess;
    delete legacy.runtime.transport.getSessionIdentities;
    delete legacy.runtime.transport.mgmt.getSessionIdentities;
    const noLookup = fixture();
    delete noLookup.runtime.transport.getSessionIdentities;
    delete noLookup.runtime.transport.mgmt.getSessionIdentities;
    for (const { runtime, called } of [legacy, noLookup]) {
        for (const auth of [alice, bob, admin]) {
            for (const sessionId of ["ida", "m1"]) {
                await assert.rejects(runtime.call("sendMessage", { sessionId, prompt: "hi" }, auth), incompatible);
                await assert.rejects(runtime.call("getSessionEvents", { sessionId }, auth), incompatible);
            }
        }
        assert.equal(called("sendMessage").length + called("getSessionEvents").length, 0, "no handler reached");
    }
});

test("P14 an access snapshot that does not state the identity mode is refused", async () => {
    const { runtime, called } = fixture();
    const real = runtime.transport.getSessionAccess;
    runtime.transport.getSessionAccess = async (...args) => {
        const snapshot = await real(...args);
        if (!snapshot) return snapshot;
        const { identityMode: _drop, identityOwner: _owner, viewerIsIdentityOwner: _is, ...rest } = snapshot;
        return rest;
    };
    for (const auth of [alice, bob, admin]) {
        await assert.rejects(runtime.call("sendMessage", { sessionId: "ida", prompt: "hi" }, auth), incompatible);
    }
    assert.equal(called("sendMessage").length, 0);
});

import { createConnectionHandler } from "../api/ws.js";
import { EventEmitter } from "node:events";

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.OPEN = 1;
    ws.sent = [];
    ws.closed = null;
    ws.send = (raw) => ws.sent.push(JSON.parse(raw));
    ws.close = (code, reason) => { ws.closed = { code, reason }; ws.emit("close"); };
    return ws;
}

test("P15 a stale public canvas link to an identity session is refused over WebSocket (4401)", async () => {
    const { runtime } = fixture();
    runtime.__tokenSession = "ida";
    const ws = fakeSocket();
    await createConnectionHandler(runtime)(ws, { headers: {}, url: "/?canvasShare=stale-tok" });
    assert.equal(ws.closed?.code, 4401);

    // A transport with no identity lookup cannot prove the target is not an identity session: dead link.
    const legacy = fixture();
    legacy.runtime.__tokenSession = "m1";
    delete legacy.runtime.transport.getSessionIdentities;
    delete legacy.runtime.transport.mgmt.getSessionIdentities;
    const ws2 = fakeSocket();
    await createConnectionHandler(legacy.runtime)(ws2, { headers: {}, url: "/?canvasShare=stale-tok" });
    assert.equal(ws2.closed?.code, 4401);
    assert.equal(legacy.called("downloadArtifactBinary").length, 0);
});

test("P16 an open share socket closes (4403) once its link resolves to an identity session or loses its identity lookup", async () => {
    process.env.PILOTSWARM_SHARE_REVALIDATE_MS = "30";
    try {
        for (const flip of [
            // Same session and slot, but the lookup now reports it as an identity row.
            (rt) => {
                const asUser = async (ids) => new Map((ids || []).map((id) => [id, { mode: "user", ...ALICE, rootSessionId: id }]));
                rt.transport.getSessionIdentities = asUser;
                rt.transport.mgmt.getSessionIdentities = asUser;
            },
            (rt) => { delete rt.transport.getSessionIdentities; delete rt.transport.mgmt.getSessionIdentities; },
        ]) {
            const { runtime } = fixture();
            runtime.__tokenSession = "m1";
            const ws = fakeSocket();
            await createConnectionHandler(runtime)(ws, { headers: {}, url: "/?canvasShare=tok-m1" });
            assert.equal(ws.closed, null, "managed link accepted");
            flip(runtime);
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(ws.closed?.code, 4403);
        }
    } finally {
        delete process.env.PILOTSWARM_SHARE_REVALIDATE_MS;
    }
});

import express from "express";
import { createApiRouter } from "../api/router.js";

test("P17 REST over HTTP: the caller creates and talks to its identity session; others are denied; the binding cannot change", async (t) => {
    const { runtime, called } = fixture();
    const users = { alice, bob, admin };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({
        runtime,
        requireAuth: (req, res, next) => {
            const auth = users[req.get("x-test-user")];
            if (!auth) return res.status(401).json({ error: { code: "UNAUTHENTICATED" } });
            req.auth = auth;
            next();
        },
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = (user, method, path, body) => fetch(`${base}${path}`, {
        method, headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });

    // Create: the owner is the authenticated caller, never the body.
    assert.equal((await call("alice", "POST", "/sessions/with-identity", { model: "m", identity: "user", owner: { provider: "dev", subject: "mallory" } })).status, 400,
        "START-ID: an owner in the body is refused before any write");
    const created = await call("alice", "POST", "/sessions/with-identity", { model: "m", identity: "user" });
    assert.ok(created.ok, `create ${created.status}`);
    const [[, opts]] = called("createSession");
    assert.deepEqual([opts.identityId, opts.owner.provider, opts.owner.subject], ["user", ALICE.provider, ALICE.subject]);
    assert.equal((await call(null, "POST", "/sessions/with-identity", { model: "m", identity: "user" })).status, 401);

    // Owner talks to it.
    assert.ok((await call("alice", "POST", "/sessions/ida/messages", { prompt: "hi" })).ok);
    assert.ok((await call("alice", "GET", "/sessions/ida")).ok);
    assert.equal(called("sendMessage").length, 1);

    // Others, admin included, are denied with no effect.
    for (const user of ["bob", "admin"]) {
        assert.equal((await call(user, "POST", "/sessions/ida/messages", { prompt: "x" })).status, 404, `${user} send`);
        assert.equal((await call(user, "GET", "/sessions/ida")).status, 404, `${user} read`);
    }
    assert.equal(called("sendMessage").length, 1);

    // The binding cannot be changed or shared, by its owner either.
    assert.equal((await call("alice", "PUT", "/sessions/ida/visibility", { visibility: "shared_write" })).status, 403);
    assert.equal((await call("alice", "POST", "/sessions/ida/shares", { user: BOB, access: "write" })).status, 403);
    assert.equal(called("setSessionVisibility").length + called("grantSessionShare").length, 0);
});

// ── session discovery — a listing page's next cursor never carries a hidden row ──
//
// A keyset source (updated_at DESC, session_id DESC) whose own cursor is its last raw row, as the
// management client pages. Identity rows are interleaved; several raw pages end on a hidden one.
function keysetFixture() {
    const f = fixture();
    const plan = ["m1", "ida", "m2", "idb", "ida-child", "ida", "m3", "m4", "idb", "m5", "ida", "idb"];
    let t = 1_700_000_100_000;
    const rows = plan.map((key, i) => {
        const base = rowOf(key.startsWith("m") ? "m1" : key);
        const sessionId = `${key}-${String(i).padStart(2, "0")}`;
        return { ...base, sessionId, rootSessionId: sessionId, updatedAt: (t -= 1000) };
    });
    const after = (c) => (r) => r.updatedAt < c.updatedAt || (r.updatedAt === c.updatedAt && r.sessionId < c.sessionId);
    const sourceCalls = [];
    f.runtime.transport.mgmt.listSessionsPage = async (opts = {}) => {
        sourceCalls.push(opts);
        const limit = opts.limit ?? 50;
        const pool = opts.cursor ? rows.filter(after(opts.cursor)) : rows;
        const page = pool.slice(0, limit);
        const last = page[page.length - 1];
        const hasMore = pool.length > limit;
        return { sessions: page.map((r) => ({ ...r })), hasMore, ...(hasMore && last ? { nextCursor: { updatedAt: last.updatedAt, sessionId: last.sessionId } } : {}) };
    };
    return { ...f, rows, sourceCalls };
}

async function walkPages(runtime, viewer, limit) {
    const pages = [];
    let cursor;
    for (let n = 0; n < 50; n++) {
        const page = await runtime.call("listSessionsPage", { limit, ...(cursor ? { cursor } : {}) }, viewer);
        pages.push(page);
        if (!page.hasMore) return pages;
        cursor = page.nextCursor;
    }
    throw new Error("pagination did not terminate");
}

test("P19 listSessionsPage never puts a hidden identity row in the next cursor", async () => {
    for (const [label, viewer, ownIdentity] of [["admin", admin, null], ["bob", bob, "idb"], ["alice", alice, "ida"]]) {
        for (const limit of [1, 2, 3]) {
            const { runtime, rows } = keysetFixture();
            const isHidden = (r) => r.identityMode === "user" && !r.sessionId.startsWith(`${ownIdentity}-`);
            const hidden = rows.filter(isHidden);
            assert.ok(hidden.length > 0);
            for (const page of await walkPages(runtime, viewer, limit)) {
                const text = JSON.stringify(page.nextCursor ?? null);
                for (const h of hidden) {
                    assert.equal(text.includes(h.sessionId), false, `${label}/${limit}: cursor carries hidden id ${h.sessionId}`);
                    assert.equal(text.includes(String(h.updatedAt)), false, `${label}/${limit}: cursor carries a hidden row's updatedAt`);
                }
                for (const row of page.sessions) assert.equal(isHidden(row), false, `${label}/${limit}: hidden row ${row.sessionId} listed`);
                if (page.hasMore) {
                    const last = page.sessions.at(-1);
                    assert.ok(last, `${label}/${limit}: hasMore on an empty page`);
                    assert.deepEqual(page.nextCursor, { updatedAt: last.updatedAt, sessionId: last.sessionId }, `${label}/${limit}: cursor is the last row shown`);
                }
            }
        }
    }
});

test("P20 paging past hidden identity rows still reaches every visible row exactly once, in order", async () => {
    for (const [label, viewer, ownIdentity] of [["admin", admin, null], ["bob", bob, "idb"], ["alice", alice, "ida"]]) {
        for (const limit of [1, 2, 3, 50]) {
            const { runtime, rows } = keysetFixture();
            const expected = rows
                .filter((r) => r.identityMode !== "user" || (ownIdentity && r.sessionId.startsWith(`${ownIdentity}-`)))
                .map((r) => r.sessionId);
            const pages = await walkPages(runtime, viewer, limit);
            const seen = pages.flatMap((p) => p.sessions.map((r) => r.sessionId));
            assert.deepEqual(seen, expected, `${label}/${limit}`);
            for (const p of pages) assert.ok(p.sessions.length <= limit, `${label}/${limit}: page within limit`);
            // Full pages: every page but the last is filled (hidden rows do not shrink pages).
            for (const p of pages.slice(0, -1)) assert.equal(p.sessions.length, limit, `${label}/${limit}: page filled`);
        }
    }
    // A raw page made only of hidden rows (for admin, rows 3..5 after m2) is skipped, not returned empty.
    const { runtime, rows } = keysetFixture();
    const page = await runtime.call("listSessionsPage", { limit: 2, cursor: { updatedAt: rows[2].updatedAt, sessionId: rows[2].sessionId } }, admin);
    assert.deepEqual(page.sessions.map((r) => r.sessionId), ["m3-06", "m4-07"]);
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.nextCursor, { updatedAt: rows[7].updatedAt, sessionId: "m4-07" });
});

// ── The fact store is OFF in identity sessions whose identity declares features.facts "off" (the default is on) ──
test("P21: facts REST naming an identity session refuses IDENTITY_FACTS_DISABLED (owner included); others get NOT_FOUND; no store call", async (t) => {
    const { runtime, calls } = fixture();
    useRunAsMeRegistry(true, { userFeatures: { facts: "off" } });
    t.after(() => useRunAsMeRegistry(true, {}));
    runtime.transport.storeFact = async (...a) => { calls.push(["storeFact", ...a]); return { stored: true }; };
    runtime.transport.deleteFactRecord = async (...a) => { calls.push(["deleteFact", ...a]); return { deleted: true }; };
    const factsOff = (err) => {
        assert.equal(err.code, "IDENTITY_FACTS_DISABLED", `expected IDENTITY_FACTS_DISABLED, got ${err.code}: ${err.message}`);
        assert.equal(err.status, 403);
        return true;
    };
    const ops = (sid) => [
        ["readFacts", { sessionId: sid }],
        ["similarFacts", { scopeKey: `session:${sid}:fa` }],
        ["storeFact", { input: { key: "k", value: 1, sessionId: sid } }],
        ["storeFact", { input: { key: "k", value: 1, scopeKey: `session:${sid}:k` } }],
        ["deleteFact", { input: { key: "k", sessionId: sid } }],
    ];
    for (const sid of ["ida", "ida-child"]) {
        for (const [method, params] of ops(sid)) {
            await assert.rejects(runtime.call(method, params, alice), factsOff, `alice ${method} ${sid}`);
            await assert.rejects(runtime.call(method, params, bob), notFound, `bob ${method} ${sid}`);
            await assert.rejects(runtime.call(method, params, admin), notFound, `admin ${method} ${sid}`);
        }
    }
    const touched = calls.filter(([n]) => ["readFacts", "similarFacts", "storeFact", "deleteFact"].includes(n));
    assert.deepEqual(touched, [], "no identity-scoped facts call reached the store");
});

test("P22: unscoped facts reads never return an identity session's facts, its owner included", async () => {
    const { runtime } = fixture();
    for (const [method, params] of [["readFacts", {}], ["searchFacts", { query: "f" }], ["similarFacts", { scopeKey: "shared:fs" }]]) {
        for (const caller of [alice, bob, admin]) {
            const seen = factSessions(await runtime.call(method, params, caller));
            assert.deepEqual(seen.filter((s) => s === "ida" || s === "ida-child" || s === "idb"), [], `${method}`);
            assert.ok(seen.includes("m1"), `${method}: managed facts are unchanged`);
            if (method === "readFacts" && caller === admin) assert.ok(seen.includes(null), "global facts are unchanged");
        }
    }
});

test("P23: managed-session facts REST is unchanged", async () => {
    const { runtime, called } = fixture();
    runtime.transport.storeFact = async () => ({ stored: true });
    const res = await runtime.call("readFacts", { sessionId: "m1" }, bob);
    assert.ok(factSessions(res).includes("m1"));
    assert.deepEqual(await runtime.call("storeFact", { input: { key: "k", value: 1, sessionId: "m1" } }, bob), { stored: true });
    assert.equal(called("readFacts").length, 1);
});

test("P24: bootstrap advertises the Run as me capability from the identity registry", async () => {
    const { runtime } = fixture();
    assert.equal((await runtime.getBootstrap()).identitySessions, "available");
    await withIdentityRegistry(false, async () => {
        assert.equal((await runtime.getBootstrap()).identitySessions, undefined);
    });
});

const SNAPSHOT = { schema: 2, catalogHash: "h", workerVersion: "t", computedAt: "t", agents: {
    "deployment:reader": { eligible: true, unsupported: [] },
    "deployment:alpha": { eligible: false, unsupported: [{ kind: "tool", name: "create_work_pod", reason: "uses the deployment's own credentials" }] },
    "package:pa:helper": { eligible: false, unsupported: [{ kind: "mcp", name: "alice-private-db", reason: "a package server, which never runs with this identity" }] },
    "package:pb:helper": { eligible: true, unsupported: [] },
} };
// The copy each owner would start: baked deployment agents by name; a package agent only as the viewer's own or shared copy.
const COPIES = { reader: "deployment:reader", alpha: "deployment:alpha" };
const copyKeyFor = (name, owner) => COPIES[name]
    ?? (name === "helper" && owner?.subject === "alice" ? "package:pa:helper" : name === "helper" && owner?.subject === "bob" ? "package:pb:helper" : null);
const FENCE_OK = async () => ({ ok: true, reason: null, exact: true, blockingWorkers: [] });

function eligibilityFixture() {
    const fx = fixture();
    fx.agentCalls = [];
    fx.runtime.transport.createSessionForAgent = async (name, opts) => { fx.agentCalls.push([name, opts]); return { sessionId: "new-agent", ...(opts?.identityId ? { identityId: opts.identityId } : {}) }; };
    fx.runtime.transport.readRunAsMeEligibility = async () => SNAPSHOT;
    fx.runtime.transport.runAsMeCopyKey = async (name, owner) => copyKeyFor(name, owner);
    fx.runtime.transport.runAsMeWorkerFence = FENCE_OK;
    return fx;
}
const denied = (pattern) => (err) => {
    assert.equal(err.status, 400, `expected 400, got ${err.status} ${err.code}: ${err.message}`);
    assert.equal(err.code, "IDENTITY_SESSION_DENIED");
    assert.match(err.message, pattern);
    return true;
};

test("P25: an agent create as you follows the published eligibility of the copy it starts", async () => {
    const { runtime, called, agentCalls } = eligibilityFixture();
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "alpha", identity: "user" }, alice),
        denied(/^This identity is not available for alpha\. Off for this identity: create_work_pod \(uses the deployment's own credentials\)/));
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "unknown", identity: "user" }, alice),
        denied(/^This identity is not available for unknown\. Whether this identity can use this agent is not known$/));
    await assert.rejects(runtime.call("createSessionForAgent", { agentName: "reader", identityMode: "other" }, alice),
        (err) => err.status === 400 && err.code === "IDENTITY_SELECTOR_INVALID");
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user" }, { principal: null, authorization: { role: "anonymous" } }),
        (err) => err.status === 401 || err.status === 403);
    assert.equal(agentCalls.length, 0);
    assert.equal(called("createSessionForWorkflow").length, 0);

    await runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user", visibility: "shared_write" }, alice);
    assert.equal(agentCalls.length, 1);
    assert.equal(agentCalls[0][0], "reader");
    assert.equal(agentCalls[0][1].identityId, "user");
    assert.equal(agentCalls[0][1].visibility, "private", "an identity session is always private");
    assert.deepEqual({ provider: agentCalls[0][1].owner?.provider, subject: agentCalls[0][1].owner?.subject }, ALICE);

    // Fail closed: no snapshot, an unreadable one, or no way to resolve the copy.
    for (const read of [async () => null, async () => { throw new Error("database unavailable"); }]) {
        runtime.transport.readRunAsMeEligibility = read;
        await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user" }, alice), denied(/not published/));
    }
    runtime.transport.readRunAsMeEligibility = async () => SNAPSHOT;
    delete runtime.transport.runAsMeCopyKey;
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user" }, alice), denied(/can use this agent is not known/));
    assert.equal(agentCalls.length, 1);

    await runtime.call("createSessionForAgent", { agentName: "alpha" }, alice);
    await runtime.call("createSessionForWorkflow", { ref: "pkg/wf" }, alice);
    assert.equal(agentCalls.length, 2);
    // The selectors reach the writer exactly as sent (it resolves them again); a managed create runs no Run-as-me path.
    assert.equal(agentCalls[1][1].identityMode, undefined, "an omitted selector stays omitted (the writer binds the default)");
    assert.equal(agentCalls[1][1].identityId, undefined, "no identityId is added to what the caller sent");
    assert.equal(called("createSessionForWorkflow").length, 1);
});

test("an agent that needs a tool the default identity cannot use is refused for it, and its row says why for that identity", async () => {
    const { runtime, agentCalls } = eligibilityFixture();
    runtime.transport.listCreatableAgents = async () => [{ name: "reader", source: "builtin" }, { name: "alpha", source: "builtin" }];
    const limited = { eligible: false, unsupported: [{ kind: "mcp", name: "mail", reason: "does not serve this identity" }] };
    runtime.transport.readRunAsMeEligibility = async () => ({ ...SNAPSHOT, identities: { default: { "deployment:reader": limited }, user: SNAPSHOT.agents } });
    const why = "Off for this identity: mail (does not serve this identity)";
    for (const identity of [{}, { identity: "default" }]) {
        await assert.rejects(runtime.call(identity.identity ? "createSessionForAgentWithIdentity" : "createSessionForAgent", { agentName: "reader", ...identity }, alice),
            (err) => denied(/^This identity is not available for reader\./)(err) && err.message.endsWith(why) && err.blockers[0].name === "mail");
    }
    assert.equal(agentCalls.length, 0);
    await runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user" }, alice);
    await runtime.call("createSessionForAgent", { agentName: "alpha" }, alice);
    assert.equal(agentCalls.length, 2, "the other identity, and an agent without a limit");
    const [reader, alpha] = await runtime.call("listCreatableAgents", {}, alice);
    assert.deepEqual(reader.runAsMe.identities, { user: { eligible: true, reason: null }, default: { eligible: false, reason: why } });
    assert.equal("identities" in alpha.runAsMe, false, "one answer is right for the other identity");
});

test("P25w: a Workflow create as you binds the signed-in owner on the writer's own path; a denied one reaches no transport", async (t) => {
    const { runtime, called } = eligibilityFixture();
    const workflowCalls = () => called("createSessionForWorkflow");
    for (const selector of [{ identityId: "user" }]) {
        await runtime.call("createSessionForWorkflow", { ref: "pkg/wf", visibility: "shared_write", ...selector }, alice);
        const [, ref, opts] = workflowCalls().at(-1);
        assert.equal(ref, "pkg/wf");
        assert.deepEqual({ provider: opts.owner?.provider, subject: opts.owner?.subject }, ALICE, "the owner is the signed-in caller");
        assert.equal(opts.visibility, "private", "an identity session is always private");
        assert.deepEqual(opts.identityBindContext, { surface: "portal", route: "workflow", personSignedIn: true });
        for (const [key, value] of Object.entries(selector)) assert.equal(opts[key], value, "the selector reaches the writer unchanged");
    }
    assert.equal(workflowCalls().length, 1);

    // A Workflow root selects its identity with identityId only: the legacy identityMode selector is refused.
    await assert.rejects(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityMode: "user" }, alice),
        (err) => err.status === 400 && err.code === "IDENTITY_SELECTOR_INVALID");
    // Denied: anonymous, the worker fence closed, Workflows off as you. Nothing reaches the transport.
    await assert.rejects(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityId: "user" }, { principal: null, authorization: { role: "anonymous" } }),
        (err) => err.status === 401 || err.status === 403);
    runtime.transport.runAsMeWorkerFence = async () => ({ ok: false, reason: "A worker cannot check Run as me.", blockingWorkers: ["w1"] });
    await assert.rejects(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityId: "user" }, alice), denied(/A worker cannot check Run as me/));
    runtime.transport.runAsMeWorkerFence = FENCE_OK;
    // The owner-bound identity declares no Workflows.
    useRunAsMeRegistry(true, { userFeatures: { workflows: false } });
    try {
        await assert.rejects(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityId: "user" }, alice), denied(/does not run Workflows with this identity/));
    } finally {
        useRunAsMeRegistry(true, {});
    }
    assert.equal(workflowCalls().length, 1, "no denied create reached the transport");

    // The default identity is unchanged: no selector is added and the requested visibility stands.
    await runtime.call("createSessionForWorkflow", { ref: "pkg/wf", visibility: "shared_write" }, alice);
    const [, , plain] = workflowCalls().at(-1);
    assert.equal(plain.identityId, undefined);
    assert.equal(plain.identityMode, undefined);
    assert.equal(plain.visibility, "shared_write");
});

test("P25x: each creatable Workflow row says whether it can run as you; the server decides again at create", async () => {
    const { runtime } = eligibilityFixture();
    runtime.transport.listCreatableWorkflows = async () => [{ ref: "pkg/wf", name: "wf", package: "pkg" }];
    assert.deepEqual((await runtime.call("listCreatableWorkflows", {}, alice))[0].runAsMe, { eligible: true, reason: null });
    runtime.transport.runAsMeWorkerFence = async () => ({ ok: false, reason: "A worker cannot check Run as me.", blockingWorkers: ["w1"] });
    assert.deepEqual((await runtime.call("listCreatableWorkflows", {}, alice))[0].runAsMe, { eligible: false, reason: "A worker cannot check Run as me." });
    runtime.transport.runAsMeWorkerFence = FENCE_OK;
    useRunAsMeRegistry(true, { userFeatures: { workflows: false } });
    try {
        assert.deepEqual((await runtime.call("listCreatableWorkflows", {}, alice))[0].runAsMe,
            { eligible: false, reason: "This deployment does not run Workflows with this identity." });
    } finally {
        useRunAsMeRegistry(true, {});
    }
    await withIdentityRegistry(false, async () => {
        assert.equal((await runtime.call("listCreatableWorkflows", {}, alice))[0].runAsMe, undefined, "no field when identity sessions are off");
    });
});

test("P25b: with Run-as-me registered, each creatable agent row says whether its own copy can run as you, and why not", async () => {
    {
        const { runtime } = eligibilityFixture();
        runtime.transport.listCreatableAgents = async (owner) => [{ name: "reader", source: "builtin" }, { name: "alpha", source: "builtin" },
            { name: "legacy", source: "builtin" },
            ...(owner?.subject === "alice" ? [{ name: "helper", source: "package", packageId: "pa", scope: "user" }] : []),
            ...(owner?.subject === "bob" ? [{ name: "helper", source: "package", packageId: "pb", scope: "user" }] : [])];
        const rows = await runtime.call("listCreatableAgents", {}, alice);
        const by = Object.fromEntries(rows.map((r) => [r.name, r.runAsMe]));
        assert.deepEqual(by.reader, { eligible: true, reason: null });
        assert.deepEqual(by.alpha, { eligible: false, reason: "Off for this identity: create_work_pod (uses the deployment's own credentials)" });
        assert.deepEqual(by.legacy, { eligible: false, reason: "Whether this identity can use this agent is not known" });
        assert.deepEqual(by.helper, { eligible: false, reason: "Off for this identity: alice-private-db (a package server, which never runs with this identity)" });
        const bobRows = await runtime.call("listCreatableAgents", {}, bob);
        assert.deepEqual(bobRows.find((r) => r.name === "helper").runAsMe, { eligible: true, reason: null }, "Bob sees only his own copy's status");
        assert.ok(!JSON.stringify(bobRows).includes("alice-private-db"), "no other owner's dependency names");
        await withIdentityRegistry(false, async () => {
            const plain = await runtime.call("listCreatableAgents", {}, alice);
            assert.ok(plain.every((r) => r.runAsMe === undefined), "no Run as me field when identity sessions are off");
        });
    }
});

test("P25c: two owners with same-named copies each get their own answer; a name only another owner has reads as unknown", async () => {
    const { runtime, agentCalls } = eligibilityFixture();
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "helper", identity: "user" }, alice),
        denied(/alice-private-db/));
    await runtime.call("createSessionForAgentWithIdentity", { agentName: "helper", identity: "user" }, bob);
    assert.equal(agentCalls.length, 1);
    const carol = as(CAROL);
    let unknownMessage, foreignMessage;
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "nobody-has-this", identity: "user" }, carol), (e) => { unknownMessage = e.message; return true; });
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "helper", identity: "user" }, carol), (e) => { foreignMessage = e.message; return true; });
    assert.equal(foreignMessage.replace("helper", "X"), unknownMessage.replace("nobody-has-this", "X"), "hidden and unknown read the same");
    assert.ok(!foreignMessage.includes("alice-private-db"));
});

test("P25d: while a worker without the Run-as-me check serves, no Run-as-me session starts, Generic or named", async () => {
    {
        const { runtime, called, agentCalls } = eligibilityFixture();
        runtime.transport.runAsMeWorkerFence = async () => ({ ok: false, reason: "A worker that cannot check this identity is still serving. Try again after the rollout finishes.", blockingWorkers: ["old-1"] });
        await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user" }, alice), denied(/cannot check this identity is still serving/));
        await assert.rejects(runtime.call("createSessionWithIdentity", { identity: "user" }, alice), denied(/cannot check this identity is still serving/));
        assert.equal(agentCalls.length, 0);
        const before = called("createSession").length;
        runtime.transport.listCreatableAgents = async () => [{ name: "reader", source: "builtin" }];
        const rows = await runtime.call("listCreatableAgents", {}, alice);
        assert.deepEqual(rows[0].runAsMe, { eligible: false, reason: "A worker that cannot check this identity is still serving. Try again after the rollout finishes." });
        assert.ok(!JSON.stringify(rows).includes("old-1"), "worker ids stay out of the answer");
        delete runtime.transport.runAsMeWorkerFence;
        await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "user" }, alice), denied(/./), "a transport with no fence refuses named agents");
        await runtime.call("createSession", {}, alice);
        assert.equal(called("createSession").length, before + 1, "managed creates are not fenced");
    }
});

test("P26: the HTTP agent and Workflow create routes carry identityMode to the server, so the refusal is reachable", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    // START-ID: identityMode is retired (the raw body check refuses it); an explicit identity travels on the named routes.
    for (const name of ["createSessionWithIdentity", "createSessionForAgentWithIdentity", "createSessionForWorkflowWithIdentity"]) {
        assert.equal(getOperation(name)?.params?.identity?.in, "body", name);
    }
});

// ── Run-as-me canvases are display-only in the portal too (canvas KV declared off: features.canvasKv false; the default is true) ──
test("P-C1: canvas KV, canvas files and page actions on an identity session refuse IDENTITY_TOOL_NOT_SUPPORTED for the owner, NOT_FOUND for others; no transport call", async (t) => {
    const { runtime, calls } = fixture();
    useRunAsMeRegistry(true, { userFeatures: { canvasKv: false } });
    t.after(() => useRunAsMeRegistry(true, {}));
    for (const name of ["readCanvasKv", "writeCanvasKv", "canvasWorkspace", "canvasKvSubscribe"]) {
        runtime.transport[name] = async (...a) => { calls.push([name, ...a]); return { ok: true }; };
    }
    const unsupported = (err) => {
        assert.equal(err.code, "IDENTITY_TOOL_NOT_SUPPORTED", `expected IDENTITY_TOOL_NOT_SUPPORTED, got ${err.code}: ${err.message}`);
        assert.equal(err.status, 403);
        return true;
    };
    const ops = (sid) => [
        ["readCanvasKv", { sessionId: sid, slot: 1 }],
        ["writeCanvasKv", { sessionId: sid, slot: 1, ops: [{ op: "put", key: "app/x", value: 1 }] }],
        ["canvasWorkspace", { sessionId: sid, slot: 1, call: { op: "list" } }],
        ["sendMessage", { sessionId: sid, prompt: "[canvas-action] {\"action\":\"go\"}" }],
    ];
    for (const sid of ["ida", "ida-child"]) {
        for (const [method, params] of ops(sid)) {
            await assert.rejects(runtime.call(method, params, alice), unsupported, `alice ${method} ${sid}`);
            await assert.rejects(runtime.call(method, params, bob), notFound, `bob ${method} ${sid}`);
            await assert.rejects(runtime.call(method, params, admin), notFound, `admin ${method} ${sid}`);
        }
    }
    const touched = calls.filter(([n]) => ["readCanvasKv", "writeCanvasKv", "canvasWorkspace", "sendMessage"].includes(n));
    assert.deepEqual(touched, [], "nothing reached the transport");
    // The owner's plain chat is unchanged, and managed sessions keep canvas actions.
    await runtime.call("sendMessage", { sessionId: "ida", prompt: "hello" }, alice);
    await runtime.call("sendMessage", { sessionId: "m1", prompt: "[canvas-action] {\"action\":\"go\"}" }, bob);
    await runtime.call("readCanvasKv", { sessionId: "m1", slot: 1 }, bob);
    assert.equal(calls.filter(([n]) => n === "sendMessage").length, 2);
    assert.equal(calls.filter(([n]) => n === "readCanvasKv").length, 1);
});

test("P-C1b: an identity that declares canvasActions gives its owner canvas files and page actions; everyone else still gets NOT_FOUND", async (t) => {
    const { runtime, calls } = fixture();
    useRunAsMeRegistry(true, { userFeatures: { canvasActions: true, canvasKv: false } });
    t.after(() => useRunAsMeRegistry(true, {}));
    for (const name of ["readCanvasKv", "canvasWorkspace"]) runtime.transport[name] = async (...a) => { calls.push([name, ...a]); return { ok: true }; };
    const files = ["canvasWorkspace", { sessionId: "ida", slot: 1, call: { op: "list" } }];
    const action = ["sendMessage", { sessionId: "ida", prompt: "[canvas-action] {\"action\":\"go\"}" }];
    for (const who of [bob, admin]) for (const [method, params] of [files, action]) await assert.rejects(runtime.call(method, params, who), notFound);
    assert.deepEqual(calls.filter(([n]) => ["canvasWorkspace", "sendMessage"].includes(n)), []);
    await runtime.call(...action, alice);
    await runtime.call(...files, alice);
    assert.deepEqual(calls.filter(([n]) => ["canvasWorkspace", "sendMessage"].includes(n)).map(([n]) => n).sort(), ["canvasWorkspace", "sendMessage"]);
    await assert.rejects(runtime.call("readCanvasKv", { sessionId: "ida", slot: 1 }, alice), { code: "IDENTITY_TOOL_NOT_SUPPORTED" }, "KV stays its own declaration");
});

// ── Requirement 1: a deployment's identities are its own; one non-default identity's limits are not another's ──
test("P25f: each identity gets its own answer in agent and Workflow rows and at create; an ordinary identity has no limits", async (t) => {
    const register = (...owners) => {
        resetIdentityRegistryForTests();
        registerIdentity({ id: "base", label: "Base", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
        registerIdentity({ id: "robot", label: "Robot", provider: ambientProvider(), policy: { sharing: "allowed" } });
        for (const [id, workflows] of owners) registerIdentity({ id, label: id, provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private", features: { workflows } } });
        declareNoInteractionPolicy();
    };
    t.after(() => useRunAsMeRegistry(true, {}));
    const yes = { eligible: true, unsupported: [] };
    const no = { eligible: false, unsupported: [{ kind: "mcp", name: "wiki", reason: "does not serve this identity" }] };
    const rowsOf = async (runtime) => {
        runtime.transport.listCreatableAgents = async () => [{ name: "reader", source: "builtin" }];
        runtime.transport.listCreatableWorkflows = async () => [{ ref: "pkg/wf", name: "wf", package: "pkg" }];
        return [(await runtime.call("listCreatableAgents", {}, alice))[0].runAsMe, (await runtime.call("listCreatableWorkflows", {}, alice))[0].runAsMe];
    };

    register(["mine", true], ["other", false]);
    const { runtime, agentCalls } = eligibilityFixture();
    runtime.transport.readRunAsMeEligibility = async () => ({ ...SNAPSHOT, agents: { "deployment:reader": no },
        identities: { mine: { "deployment:reader": yes }, other: { "deployment:reader": no } } });
    const [agent, workflow] = await rowsOf(runtime);
    assert.equal(agent.eligible, false, "the combined answer stays the narrow one");
    assert.deepEqual(Object.keys(agent.identities).sort(), ["mine", "other"], "robot is not limited, so it is not named");
    assert.deepEqual([agent.identities.mine.eligible, agent.identities.other.eligible], [true, false]);
    assert.deepEqual([workflow.eligible, workflow.identities.mine.eligible, workflow.identities.other.eligible], [false, true, false]);
    await runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "mine" }, alice);
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "other" }, alice), denied(/wiki/));
    assert.deepEqual(agentCalls.map(([, opts]) => opts.identityId), ["mine"]);

    // While one live worker checks only the combined answer, an exact approval is not used: that worker would refuse the bind.
    runtime.transport.runAsMeWorkerFence = async () => ({ ok: true, reason: null, blockingWorkers: [] });
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "mine" }, alice), denied(/wiki/));
    assert.equal((await rowsOf(runtime))[0].identities.mine.eligible, false);
    runtime.transport.runAsMeWorkerFence = FENCE_OK;

    // A fence that closes between the two reads of one create refuses it.
    let reads = 0;
    runtime.transport.runAsMeWorkerFence = async () => (++reads === 1 ? FENCE_OK() : { ok: false, reason: "Closed meanwhile.", blockingWorkers: [] });
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "mine" }, alice), denied(/Closed meanwhile/));
    runtime.transport.runAsMeWorkerFence = FENCE_OK;

    // An older worker publishes only the combined answer: it is used, never widened.
    runtime.transport.readRunAsMeEligibility = async () => ({ ...SNAPSHOT, agents: { "deployment:reader": no } });
    await assert.rejects(runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "mine" }, alice), denied(/wiki/));

    // A row names only what this viewer may discover, and the viewer-less bootstrap names nothing.
    resetIdentityRegistryForTests();
    registerIdentity({ id: "base", label: "Base", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    for (const id of ["mine", "secret"]) registerIdentity({ id, label: id, provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private", canBind: () => id === "mine" } });
    declareNoInteractionPolicy();
    const hidden = eligibilityFixture().runtime;
    const seen = await hidden.call("listBindableIdentities", {}, alice);
    for (const row of await rowsOf(hidden)) {
        assert.ok(!JSON.stringify(row).includes("secret"));
        assert.deepEqual(Object.keys(row.identities), seen.identities.map((i) => i.id).filter((id) => id !== "base"));
    }
    assert.ok(!JSON.stringify(await hidden.getBootstrap()).includes("secret"));

    register();
    const unlimited = { eligible: true, reason: null, identities: {} };
    assert.deepEqual(await rowsOf(eligibilityFixture().runtime), [unlimited, unlimited]);

    // No owner-bound identity at all: an agent that does not work with one of the others is still off for that one.
    const ordinary = eligibilityFixture();
    ordinary.runtime.transport.readRunAsMeEligibility = async () => ({ ...SNAPSHOT, agents: {}, identities: { robot: { "deployment:reader": no } } });
    const [limitedRow] = await rowsOf(ordinary.runtime);
    assert.deepEqual(Object.entries(limitedRow.identities).map(([id, { eligible }]) => [id, eligible]), [["robot", false]]);
    await assert.rejects(ordinary.runtime.call("createSessionForAgentWithIdentity", { agentName: "reader", identity: "robot" }, alice), denied(/wiki/));
    await ordinary.runtime.call("createSessionForAgent", { agentName: "reader" }, alice);
    assert.equal(ordinary.agentCalls.length, 1);
});

// ── ROW 8: once created, a session's owning logical identity cannot change ──
//
// Every session update path is refused, typed, when its request carries an identity selector or an owner key, by raw
// presence (a value equal to the current identity, null, "" or undefined included): the whole request, nothing
// applied, no transport call. Identity selectors: 409 IDENTITY_BINDING_IMMUTABLE. Owner keys: 400
// IDENTITY_SELECTOR_INVALID; with both present the 400 answers first (request validation before the state conflict).
// Another principal still gets NOT_FOUND first. The create operations keep their identity inputs. /portal-ws carries
// no session update (subscribe, unsubscribe and theme messages only), so it has no case here.
const IMMUTABLE_BODY = { ok: false, code: "IDENTITY_BINDING_IMMUTABLE", error: "The session identity cannot be changed.",
    fix: "Create a new independent session." };
const OWNER_BODY = { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "The caller cannot set the session owner or credentials.",
    fix: "Send only the logical identity and ordinary create options." };
const SELECTOR_KEYS = ["identity", "identityId", "identityMode", "identityLabel", "logicalIdentity", "runAs"];
const OWNER_KEYS = ["owner", "ownerKind", "provider", "subject"];
// "user" is ida's current identity (a matching value); "default" another; null and "" are still present.
const SELECTOR_VALUES = ["user", "default", null, ""];
const UPDATE_WRITES = ["renameSession", "setSessionModel", "sendMessage"];

function row8Fixture() {
    const f = fixture();
    const titles = new Map(Object.keys(SESSIONS).map((id) => [id, `title-${id}`]));
    f.runtime.transport.renameSession = async (...a) => { f.calls.push(["renameSession", ...a]); titles.set(a[0], a[1]); };
    f.runtime.transport.setSessionModel = async (...a) => { f.calls.push(["setSessionModel", ...a]); };
    const writes = () => f.calls.filter(([n]) => UPDATE_WRITES.includes(n));
    return { ...f, titles, writes };
}

async function row8Http(t, runtime) {
    const users = { alice, bob, admin };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({
        runtime,
        requireAuth: (req, res, next) => {
            const auth = users[req.get("x-test-user")];
            if (!auth) return res.status(401).json({ error: { code: "UNAUTHENTICATED" } });
            req.auth = auth;
            next();
        },
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    return async (user, method, path, body) => {
        const res = await fetch(`${base}${path}`, {
            method, headers: { "content-type": "application/json", "x-test-user": user }, body: JSON.stringify(body),
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { json = text; }
        return { status: res.status, body: json };
    };
}

/** The binding as the owner reads it: identity mode and identity owner of the session row. */
async function bindingOf(runtime, sessionId, reader = alice) {
    const row = await runtime.call("getSession", { sessionId }, reader);
    return { identityMode: row?.identityMode, identity: row?.identity ?? null };
}

test("R8-1 PATCH rename with an identity selector (matching, other, null, empty) is refused 409 IDENTITY_BINDING_IMMUTABLE; nothing applied", async (t) => {
    const { runtime, titles, writes } = row8Fixture();
    const call = await row8Http(t, runtime);
    const before = await bindingOf(runtime, "ida");
    for (const key of SELECTOR_KEYS) {
        for (const value of SELECTOR_VALUES) {
            const res = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed", [key]: value });
            assert.deepEqual(res, { status: 409, body: IMMUTABLE_BODY }, `${key}=${JSON.stringify(value)}`);
        }
    }
    assert.deepEqual(writes(), [], "no rename reached the transport");
    assert.equal(titles.get("ida"), "title-ida", "the title of a mixed {title, identity} request is unchanged");
    assert.deepEqual(await bindingOf(runtime, "ida"), before, "binding unchanged");
    // A managed (default identity) session is held to the same rule.
    const res = await call("bob", "PATCH", "/management/sessions/m1", { title: "renamed", identity: "default" });
    assert.deepEqual(res, { status: 409, body: IMMUTABLE_BODY }, "managed session, matching identity");
    assert.equal(titles.get("m1"), "title-m1");
});

test("R8-2 a selector nested in options (model switch, send) is refused 409; nothing applied", async (t) => {
    const { runtime, writes } = row8Fixture();
    const call = await row8Http(t, runtime);
    for (const key of SELECTOR_KEYS) {
        const model = await call("alice", "POST", "/management/sessions/ida/model", { options: { model: "m2", [key]: "user" } });
        assert.deepEqual(model, { status: 409, body: IMMUTABLE_BODY }, `model options.${key}`);
        const send = await call("alice", "POST", "/sessions/ida/messages", { prompt: "hi", options: { [key]: "default" } });
        assert.deepEqual(send, { status: 409, body: IMMUTABLE_BODY }, `send options.${key}`);
    }
    assert.deepEqual(writes(), []);
});

test("R8-3 owner keys on an update are refused 400 IDENTITY_SELECTOR_INVALID (top level and nested); with a selector too, the 400 answers", async (t) => {
    const { runtime, titles, writes } = row8Fixture();
    const call = await row8Http(t, runtime);
    for (const key of OWNER_KEYS) {
        const value = key === "owner" ? { provider: "dev", subject: "mallory" } : "mallory";
        const top = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed", [key]: value });
        assert.deepEqual(top, { status: 400, body: OWNER_BODY }, `top-level ${key}`);
        const nested = await call("alice", "POST", "/management/sessions/ida/model", { options: { model: "m2", [key]: value } });
        assert.deepEqual(nested, { status: 400, body: OWNER_BODY }, `options.${key}`);
    }
    const both = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed", identity: "default", owner: { provider: "dev", subject: "mallory" } });
    assert.deepEqual(both, { status: 400, body: OWNER_BODY }, "owner key and selector: 400 first");
    assert.deepEqual(writes(), []);
    assert.equal(titles.get("ida"), "title-ida");
});

test("R8-4 control: a plain rename and a plain model switch still apply; the binding is unchanged", async (t) => {
    const { runtime, titles, calls } = row8Fixture();
    const call = await row8Http(t, runtime);
    const before = await bindingOf(runtime, "ida");
    const renamed = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed" });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(titles.get("ida"), "renamed");
    const model = await call("alice", "POST", "/management/sessions/ida/model", { options: { model: "m2" } });
    assert.equal(model.status, 200, JSON.stringify(model.body));
    assert.deepEqual(calls.filter(([n]) => n === "renameSession").map(([, id, title]) => [id, title]), [["ida", "renamed"]]);
    assert.equal(calls.filter(([n]) => n === "setSessionModel").length, 1);
    assert.deepEqual(await bindingOf(runtime, "ida"), before);
});

test("R8-5 another principal (admin included) gets NOT_FOUND for an identity session, not the 409; nothing applied", async (t) => {
    const { runtime, writes } = row8Fixture();
    const call = await row8Http(t, runtime);
    for (const user of ["bob", "admin"]) {
        const res = await call(user, "PATCH", "/management/sessions/ida", { title: "renamed", identity: "default" });
        assert.equal(res.status, 404, `${user}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body?.error?.code, "NOT_FOUND");
    }
    assert.deepEqual(writes(), []);
});

test("R8-6 the legacy /api/rpc dispatch (runtime.call, raw params) refuses by raw presence, undefined included; its wire body is the typed one", async () => {
    const { createJsonRpcError } = await import("../server.js");
    const { runtime, titles, writes } = row8Fixture();
    const immutable = (err) => {
        assert.equal(err?.name, "IdentitySessionError", String(err?.stack ?? err));
        assert.equal(err.code, "IDENTITY_BINDING_IMMUTABLE");
        assert.equal(err.status, 409);
        assert.deepEqual(createJsonRpcError(err), { status: 409, body: IMMUTABLE_BODY });
        return true;
    };
    for (const key of SELECTOR_KEYS) {
        for (const value of [undefined, "", "user"]) {
            await assert.rejects(runtime.call("renameSession", { sessionId: "ida", title: "x", [key]: value }, alice), immutable, `${key}=${String(value)}`);
            await assert.rejects(runtime.call("setSessionModel", { sessionId: "ida", options: { model: "m2", [key]: value } }, alice), immutable,
                `options.${key}=${String(value)}`);
        }
    }
    const owner = (err) => {
        assert.equal(err?.code, "IDENTITY_SELECTOR_INVALID", String(err?.stack ?? err));
        assert.deepEqual(createJsonRpcError(err), { status: 400, body: OWNER_BODY });
        return true;
    };
    for (const key of OWNER_KEYS) {
        await assert.rejects(runtime.call("renameSession", { sessionId: "ida", title: "x", [key]: undefined }, alice), owner, key);
    }
    assert.deepEqual(writes(), []);
    assert.equal(titles.get("ida"), "title-ida");
    // Control on the same path.
    await runtime.call("renameSession", { sessionId: "ida", title: "rpc-renamed" }, alice);
    assert.equal(titles.get("ida"), "rpc-renamed");
});

test("R8-13 the token routes answer the same fixed refusals for a selector (409) or an owner key (400); no upstream text passes", async (t) => {
    const { runtime } = row8Fixture();
    const call = await row8Http(t, runtime);
    const routes = [
        ["submit", { requestId: "r", action: "a", token: "secret-token" }],
        ["deny", { requestId: "r", action: "a" }],
        ["revoke", { resource: "ado" }],
    ];
    for (const [route, body] of routes) {
        const path = `/sessions/ida/identity-token/${route}`;
        assert.deepEqual(await call("alice", "POST", path, { ...body, identity: "default" }), { status: 409, body: IMMUTABLE_BODY }, route);
        assert.deepEqual(await call("alice", "POST", path, { ...body, subject: "mallory" }), { status: 400, body: OWNER_BODY }, route);
        const stranger = await call("bob", "POST", path, { ...body, identity: "default" });
        assert.deepEqual([stranger.status, stranger.body?.error?.code], [404, "NOT_FOUND"], route);
    }
    const { identityTokenRouteError } = await import("../identity-token-route-errors.js");
    for (const [code, variant, status] of [["IDENTITY_BINDING_IMMUTABLE", undefined, 409], ["IDENTITY_SELECTOR_INVALID", "owner-override", 400]]) {
        const hostile = Object.assign(new Error("secret-token"), { code, variant, reason: "secret-token", fix: "secret-token", status: 200 });
        const mapped = identityTokenRouteError(identityTokenRouteError(hostile));
        assert.equal(mapped.status, status, code);
        assert.doesNotMatch(JSON.stringify([mapped.message, mapped, mapped.reason ?? null]), /secret-token/, code);
    }
});

test("R8-7 the create operations still take identityMode and identityId", async (t) => {
    const { runtime, called } = row8Fixture();
    const call = await row8Http(t, runtime);
    // START-ID: identityMode is retired on create (400 before any write); identityId stays deprecated where accepted.
    assert.equal((await call("alice", "POST", "/sessions", { model: "m", identityMode: "user", identityId: "user" })).status, 400);
    assert.equal(called("createSession").length, 0);
    const created = await call("alice", "POST", "/sessions", { model: "m", identityId: "user" });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const [[, opts]] = called("createSession");
    assert.equal(opts.identityId, "user");
});

test("R8-8 control: sendMessage and steerSessionTurn with their ordinary options still apply, over HTTP and /api/rpc", async (t) => {
    const { runtime, calls } = row8Fixture();
    runtime.transport.steerSessionTurn = async (...a) => { calls.push(["steerSessionTurn", ...a]); return { ok: true }; };
    const call = await row8Http(t, runtime);
    const sent = await call("alice", "POST", "/sessions/ida/messages",
        { prompt: "hello", options: { enqueueOnly: true, clientMessageIds: ["c-1"] } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const steered = await call("alice", "POST", "/management/sessions/ida/steer", { options: { text: "go left", requestId: "r-1" } });
    assert.equal(steered.status, 200, JSON.stringify(steered.body));
    await runtime.call("sendMessage", { sessionId: "ida", prompt: "again", options: { enqueueOnly: true, clientMessageIds: ["c-2"] } }, alice);
    await runtime.call("steerSessionTurn", { sessionId: "ida", options: { text: "go right", requestId: "r-2", replacesClientMessageId: "c-2" } }, alice);
    const sends = calls.filter(([n]) => n === "sendMessage");
    assert.equal(sends.length, 2);
    // The ordinary options reach the transport unchanged (the server adds its own sender).
    assert.deepEqual(sends.map(([, id, prompt, opts]) => [id, prompt, opts.enqueueOnly, opts.clientMessageIds]),
        [["ida", "hello", true, ["c-1"]], ["ida", "again", true, ["c-2"]]]);
    assert.deepEqual(calls.filter(([n]) => n === "steerSessionTurn").map(([, id, opts]) => [id, opts.text, opts.requestId, opts.replacesClientMessageId]),
        [["ida", "go left", "r-1", undefined], ["ida", "go right", "r-2", "c-2"]]);
});

test("R8-9 free-form user data is not a selector: Workflow inputs and an input payload with fields named subject and owner are not refused", async (t) => {
    const { runtime, calls } = row8Fixture();
    runtime.transport.startSessionWorkflowDefinition = async (...a) => { calls.push(["startSessionWorkflowDefinition", ...a]); return { runId: "run-1" }; };
    runtime.transport.sendWorkflowInput = async (...a) => { calls.push(["sendWorkflowInput", ...a]); return { ok: true }; };
    const call = await row8Http(t, runtime);
    const userData = { subject: "Quarterly report", owner: "finance team", provider: "contoso" };
    const started = await call("bob", "POST", "/sessions/m1/workflow-definitions/start",
        { definitionId: "def-1", inputs: { ...userData }, vars: { ...userData }, operationId: "op-1" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const input = await call("bob", "POST", "/sessions/m1/workflow/inputs",
        { contract: "review", payload: { ...userData }, operationId: "op-2" });
    assert.equal(input.status, 200, JSON.stringify(input.body));
    await runtime.call("sendWorkflowInput", { sessionId: "m1", contract: "review", payload: { ...userData }, operationId: "op-3" }, bob);
    // A direct start (the /api/rpc dispatch, runtime.call) with the same user fields.
    await runtime.call("startSessionWorkflowDefinition",
        { sessionId: "m1", definitionId: "def-1", inputs: { ...userData }, vars: { ...userData }, operationId: "op-4" }, bob);
    const starts = calls.filter(([n]) => n === "startSessionWorkflowDefinition");
    assert.equal(starts.length, 2, "the HTTP start and the direct start both reach the transport");
    for (const [, startedId, startOpts] of starts) {
        assert.equal(startedId, "m1");
        assert.deepEqual(startOpts.inputs, userData, "the user's inputs reach the Workflow unchanged");
        assert.deepEqual(startOpts.vars, userData, "the user's vars reach the Workflow unchanged");
    }
    const inputs = calls.filter(([n]) => n === "sendWorkflowInput");
    assert.equal(inputs.length, 2);
    for (const [, id, sentInput] of inputs) {
        assert.equal(id, "m1");
        assert.deepEqual(sentInput.payload, userData, "the payload reaches the Workflow unchanged");
    }
});

// ── ROW8-NESTED: a selector or owner key nested in a container the op does not declare (Tester return of 8f31a1652) ──
//
// PATCH /management/sessions/:id declares only sessionId and title. A selector inside options, patch or input is refused
// as a whole (409, or 400 for an owner key), in both directions, with no write; title and binding unchanged. The router
// keeps only the presence of those keys from such a container (their values only, never the container's other data):
// observed at the runtime boundary (runtime.call, call-through).
const NESTED_CONTAINERS = ["options", "patch", "input"];

function recordRuntimeParams(runtime) {
    const seen = [];
    const call = runtime.call.bind(runtime);
    runtime.call = async (method, params, auth) => {
        seen.push([method, JSON.parse(JSON.stringify(params ?? {}))]);
        return call(method, params, auth);
    };
    return seen;
}

test("R8-10 PATCH rename with a selector nested in options, patch or input (user->default and default->user) is refused 409; no write; title and binding unchanged", async (t) => {
    const { runtime, titles, writes } = row8Fixture();
    const call = await row8Http(t, runtime);
    const cases = [
        { user: "alice", reader: alice, sessionId: "ida", to: "default" }, // user -> default
        { user: "bob", reader: bob, sessionId: "m1", to: "user" }, // default -> user
    ];
    for (const { user, reader, sessionId, to } of cases) {
        const before = await bindingOf(runtime, sessionId, reader);
        for (const container of NESTED_CONTAINERS) {
            const res = await call(user, "PATCH", `/management/sessions/${sessionId}`, { title: "renamed", [container]: { identityMode: to } });
            assert.deepEqual(res, { status: 409, body: IMMUTABLE_BODY }, `${sessionId} ${container}.identityMode=${to}`);
        }
        assert.equal(titles.get(sessionId), `title-${sessionId}`, `${sessionId}: title unchanged`);
        assert.deepEqual(await bindingOf(runtime, sessionId, reader), before, `${sessionId}: binding unchanged`);
    }
    assert.deepEqual(writes(), [], "zero writes");
});

test("R8-11 PATCH rename with an owner key nested in patch is refused 400; a nested selector of any value is refused; no write", async (t) => {
    const { runtime, titles, writes } = row8Fixture();
    const call = await row8Http(t, runtime);
    for (const container of NESTED_CONTAINERS) {
        const owner = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed", [container]: { owner: { provider: "dev", subject: "mallory" } } });
        assert.deepEqual(owner, { status: 400, body: OWNER_BODY }, `${container}.owner`);
        for (const value of [null, "", "user"]) {
            const res = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed", [container]: { identity: value } });
            assert.deepEqual(res, { status: 409, body: IMMUTABLE_BODY }, `${container}.identity=${JSON.stringify(value)}`);
        }
    }
    assert.deepEqual(writes(), []);
    assert.equal(titles.get("ida"), "title-ida");
});

test("R8-12 the router passes only the presence of nested selectors, never the container's other data; a plain container is dropped as before", async (t) => {
    const { runtime, titles, calls } = row8Fixture();
    const seen = recordRuntimeParams(runtime);
    const call = await row8Http(t, runtime);
    // A container with ordinary data only: dropped (renameSession does not declare it); the rename applies once.
    const plain = await call("alice", "PATCH", "/management/sessions/ida", { title: "renamed", patch: { note: "private note", color: "blue" } });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(titles.get("ida"), "renamed");
    assert.equal(calls.filter(([n]) => n === "renameSession").length, 1);
    // A container mixing a selector and other data: only the selector reaches the runtime (and is refused).
    const mixed = await call("alice", "PATCH", "/management/sessions/ida", { title: "again", patch: { identityMode: "default", note: "private note" } });
    assert.equal(mixed.status, 409);
    assert.equal(titles.get("ida"), "renamed");
    const renames = seen.filter(([m]) => m === "renameSession").map(([, p]) => p);
    assert.deepEqual(renames, [
        { sessionId: "ida", title: "renamed" },
        { sessionId: "ida", title: "again", patch: { identityMode: "default" } },
    ]);
});
