/**
 * Run-as-me emergency stop in the portal (M5-03).
 *
 * getIdentityTokenStop (GET /identity-sessions/stop) and setIdentityTokenStop (PUT, { stopped, reason }) are admin
 * operations (fleet:admin): anyone else is refused and audited. stopped must be a boolean and reason a string of at
 * most 200 characters. The changer is the signed-in admin, never a parameter, and each change is audited. While the
 * stop is on, a token submit is refused with IDENTITY_TOKEN_STOPPED before the request is read, so nothing is sealed or
 * written; a deny is still taken. A flag that cannot be read refuses the submit with a fixed error. Synthetic values only.
 *
 * Run: node --test web/test/identity-token-stop-portal.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PortalRuntime } from "../runtime.js";
import { IDENTITY_TOKEN_ROUTE_METHODS } from "../identity-token-route-errors.js";

process.env.PILOTSWARM_IDENTITY_SESSIONS = "1";

const ALICE = { provider: "entra", subject: "oid-alice" };
const BOB = { provider: "entra", subject: "oid-bob" };
const ADA = { provider: "entra", subject: "oid-ada" };
const as = (principal, role = "user") => ({ principal: { ...principal }, authorization: { role } });
const NOW = Date.UTC(2026, 11, 12, 21, 0, 0);
const STOPPED_MESSAGE = "Calls made as users are stopped by an administrator.";

const SESSIONS = { ida: { root: "ida", identity: ALICE }, idc: { root: "ida", identity: ALICE } };
const same = (a, b) => Boolean(a && b && a.provider === b.provider && a.subject === b.subject);
const identityOf = (id) => (SESSIONS[id] ? { mode: "user", provider: SESSIONS[id].identity.provider, subject: SESSIONS[id].identity.subject, rootSessionId: SESSIONS[id].root } : null);
const REQUESTS = {
    "r-1": { requestId: "r-1", sessionId: "idc", rootSessionId: "ida", resource: "example-api", owner: ALICE, status: "pending",
        action: "read items", expiresAt: Date.now() + 600_000, generation: 0 },
};

function fixture({ stopped = false, readFails = null, writeFails = null } = {}) {
    let state = { stopped, generation: stopped ? 1 : 0, changedAt: stopped ? NOW : null, changedBy: stopped ? { ...ADA } : null, reason: null };
    const seen = { stopReads: 0, stopSets: [], requestReads: 0, handoffs: [], settingsReads: 0, audits: [] };
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime._recordAudit = (entry) => { seen.audits.push(entry); return "recorded"; };
    runtime._assertIdentityTokenPortalConfig = () => ({});
    // Sealing needs the token settings (key provider): a submit that reads them has gone on towards a seal.
    runtime._identityTokenSettings = () => { seen.settingsReads += 1; throw Object.assign(new Error("settings"), { code: "IDENTITY_TOKEN_KEY_PROVIDER_MISSING" }); };
    runtime.transport = {
        getSessionAccess: async (id, viewer) => {
            const s = SESSIONS[id];
            if (!s) return null;
            return {
                rootSessionId: s.root, isSystem: false, systemVisibility: null, visibility: "private",
                viewerIsOwner: same(s.identity, viewer), owner: { ...s.identity }, viewerShareAccess: null,
                identityMode: "user", identityOwner: { ...s.identity }, viewerIsIdentityOwner: same(s.identity, viewer),
            };
        },
        getSessionIdentity: async (id) => identityOf(id),
        getSessionIdentities: async (ids) => new Map((ids || []).filter((id) => SESSIONS[id]).map((id) => [id, identityOf(id)])),
        recordAuthzAudit: async () => {},
        getIdentityTokenStopState: async () => {
            seen.stopReads += 1;
            if (readFails) throw readFails;
            return { ...state, changedBy: state.changedBy ? { ...state.changedBy } : null };
        },
        setIdentityTokenStopState: async (input) => {
            seen.stopSets.push(input);
            if (writeFails) throw writeFails;
            state = { stopped: input.stopped, generation: state.generation + 1, changedAt: NOW, changedBy: input.by ? { ...input.by } : null, reason: input.reason ?? null };
            return { ...state };
        },
        getIdentityTokenRequest: async (requestId) => {
            seen.requestReads += 1;
            return REQUESTS[requestId] ? { ...REQUESTS[requestId] } : null;
        },
        writeIdentityTokenHandoff: async (row) => { seen.handoffs.push(row); return { ok: true }; },
        mgmt: { getSessionIdentity: async (id) => identityOf(id) },
    };
    return { runtime, seen };
}

async function rejectsWith(promise, { status, code } = {}) {
    let err;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, "expected a refusal");
    if (status) assert.equal(err.status, status, `status ${err.status} ${err.code}: ${err.message}`);
    if (code) assert.equal(err.code, code, err.message);
    return err;
}

const SUBMIT = { sessionId: "idc", requestId: "r-1", action: "read items", token: "not-a-real-token" };

test("SP-01 the operations are admin-only (fleet:admin) on /identity-sessions/stop, inside the fixed error boundary", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    const get = getOperation("getIdentityTokenStop");
    const set = getOperation("setIdentityTokenStop");
    assert.ok(get && set, "the stop operations are missing from the protocol");
    assert.deepEqual([get.access, get.method, get.path], ["fleet:admin", "GET", "/identity-sessions/stop"]);
    assert.deepEqual(Object.keys(get.params || {}), []);
    assert.deepEqual([set.access, set.method, set.path], ["fleet:admin", "PUT", "/identity-sessions/stop"]);
    assert.deepEqual(Object.keys(set.params || {}).sort(), ["reason", "stopped"]);
    for (const name of ["stopped", "reason"]) assert.equal(set.params[name].in, "body");
    assert.equal(IDENTITY_TOKEN_ROUTE_METHODS.has("getIdentityTokenStop"), true);
    assert.equal(IDENTITY_TOKEN_ROUTE_METHODS.has("setIdentityTokenStop"), true);
    // Owned by the portal runtime, not by a management-client method of the same name.
    const { NON_MANAGEMENT_OPERATION_OWNERS } = await import("pilotswarm-sdk/api");
    for (const name of ["getIdentityTokenStop", "setIdentityTokenStop"]) {
        assert.deepEqual([NON_MANAGEMENT_OPERATION_OWNERS[name]?.className, NON_MANAGEMENT_OPERATION_OWNERS[name]?.method], ["PortalRuntime", "_identityTokenStopCall"], name);
    }
});

test("SP-02 a non-admin is refused and audited; nothing is read or changed", async () => {
    const { runtime, seen } = fixture();
    await rejectsWith(runtime.call("getIdentityTokenStop", {}, as(ALICE)), { status: 403, code: "FORBIDDEN" });
    await rejectsWith(runtime.call("setIdentityTokenStop", { stopped: true, reason: "x" }, as(BOB)), { status: 403, code: "FORBIDDEN" });
    assert.equal(seen.stopReads, 0);
    assert.deepEqual(seen.stopSets, []);
    for (const action of ["getIdentityTokenStop", "setIdentityTokenStop"]) {
        assert.ok(seen.audits.some((a) => a.action === action && /deny/.test(String(a.decision))), `${action} refusal audited`);
    }
});

test("SP-03 an admin reads and sets the stop; the changer is the signed-in admin; each change is audited", async () => {
    const { runtime, seen } = fixture();
    assert.deepEqual(await runtime.call("getIdentityTokenStop", {}, as(ADA, "admin")),
        { stopped: false, generation: 0, changedAtUtc: null, changedBy: null, reason: null });

    // A changer named in the parameters is ignored.
    const stopped = await runtime.call("setIdentityTokenStop", { stopped: true, reason: "incident 42", by: BOB, changedBy: BOB, owner: BOB }, as(ADA, "admin"));
    assert.deepEqual(stopped, { stopped: true, generation: 1, changedAtUtc: new Date(NOW).toISOString(), changedBy: ADA, reason: "incident 42" });
    assert.deepEqual(seen.stopSets, [{ stopped: true, reason: "incident 42", by: ADA }]);
    assert.deepEqual(await runtime.call("getIdentityTokenStop", {}, as(ADA, "admin")), stopped);
    const audit = seen.audits.find((a) => a.action === "identity_token_stop");
    assert.ok(audit, "the stop is audited");
    assert.equal(audit.decision, "allow");
    assert.equal(audit.reason, "stopped");
    assert.equal(audit.actor.subject, ADA.subject);

    const resumed = await runtime.call("setIdentityTokenStop", { stopped: false }, as(ADA, "admin"));
    assert.deepEqual([resumed.stopped, resumed.generation, resumed.reason], [false, 2, null]);
    assert.equal(seen.audits.filter((a) => a.action === "identity_token_stop").at(-1).reason, "resumed");
});

test("SP-04 stopped must be a boolean and reason a string of at most 200 characters", async () => {
    const { runtime, seen } = fixture();
    const admin = as(ADA, "admin");
    for (const params of [{}, { stopped: "true" }, { stopped: 1 }, { stopped: null }, { stopped: true, reason: 42 },
        { stopped: true, reason: "x".repeat(201) }]) {
        await rejectsWith(runtime.call("setIdentityTokenStop", params, admin), { status: 400, code: "INVALID_REQUEST" });
    }
    assert.deepEqual(seen.stopSets, []);
    const ok = await runtime.call("setIdentityTokenStop", { stopped: true, reason: "y".repeat(200) }, admin);
    assert.equal(ok.reason, "y".repeat(200));
});

test("SP-05 while stopped, a submit is refused with IDENTITY_TOKEN_STOPPED: the request is not read, nothing is sealed or written", async () => {
    const { runtime, seen } = fixture({ stopped: true });
    const err = await rejectsWith(runtime.call("submitIdentityToken", SUBMIT, as(ALICE)), { status: 503, code: "IDENTITY_TOKEN_STOPPED" });
    assert.equal(err.message, STOPPED_MESSAGE);
    assert.equal(seen.stopReads, 1);
    assert.equal(seen.requestReads, 0);
    assert.equal(seen.settingsReads, 0, "no key provider is reached, so nothing is sealed");
    assert.deepEqual(seen.handoffs, []);
    // The failed answer is audited with its code.
    assert.ok(seen.audits.some((a) => a.action === "identity_token_handoff_failed" && a.reason === "IDENTITY_TOKEN_STOPPED"));
});

test("SP-06 while stopped, a deny is still taken", async () => {
    const { runtime, seen } = fixture({ stopped: true });
    assert.deepEqual(await runtime.call("denyIdentityToken", { sessionId: "idc", requestId: "r-1", action: "read items" }, as(ALICE)),
        { ok: true, status: "denied" });
    assert.equal(seen.handoffs.length, 1);
    assert.equal(seen.handoffs[0].status, "denied");
    assert.equal(seen.handoffs[0].envelope ?? null, null);
});

test("SP-07 with the stop off, a submit goes on to the request lookup", async () => {
    const { runtime, seen } = fixture({ stopped: false });
    await rejectsWith(runtime.call("submitIdentityToken", { ...SUBMIT, requestId: "r-none" }, as(ALICE)), { status: 404, code: "IDENTITY_TOKEN_REQUEST_NOT_FOUND" });
    assert.equal(seen.stopReads, 1);
    assert.equal(seen.requestReads, 1);
});

test("SP-08 a flag that cannot be read refuses the submit (fail closed) with a fixed error, and nothing is read or written", async () => {
    const { runtime, seen } = fixture({ readFails: new Error("relation identity_token_stop at db-canary.internal does not exist") });
    const err = await rejectsWith(runtime.call("submitIdentityToken", SUBMIT, as(ALICE)), { status: 503, code: "IDENTITY_TOKEN_STOP_UNAVAILABLE" });
    assert.ok(!String(err.message).includes("canary"));
    assert.equal(seen.requestReads, 0);
    assert.equal(seen.settingsReads, 0);
    assert.deepEqual(seen.handoffs, []);
});

test("SP-09 the admin operations fail closed with a fixed error when the flag cannot be read or written", async () => {
    const failure = new Error("db-canary.internal refused");
    for (const [method, params, opts] of [["getIdentityTokenStop", {}, { readFails: failure }], ["setIdentityTokenStop", { stopped: true }, { writeFails: failure }]]) {
        const { runtime } = fixture(opts);
        const err = await rejectsWith(runtime.call(method, params, as(ADA, "admin")), { status: 503, code: "IDENTITY_TOKEN_STOP_UNAVAILABLE" });
        assert.ok(!String(err.message).includes("canary"), method);
    }
});

test("SP-10 identity sessions off: the admin operations are refused", async () => {
    const saved = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "0";
    try {
        const { runtime, seen } = fixture();
        await rejectsWith(runtime.call("getIdentityTokenStop", {}, as(ADA, "admin")), { code: "IDENTITY_SESSIONS_DISABLED" });
        await rejectsWith(runtime.call("setIdentityTokenStop", { stopped: true }, as(ADA, "admin")), { code: "IDENTITY_SESSIONS_DISABLED" });
        assert.equal(seen.stopReads, 0);
        assert.deepEqual(seen.stopSets, []);
    } finally {
        process.env.PILOTSWARM_IDENTITY_SESSIONS = saved;
    }
});
