/**
 * Run-as-me: the owner's view of the calls made as them in one session's tree (M5-02).
 *
 * listIdentityToolCalls (GET /sessions/:sessionId/identity-tool-calls, session:read) answers the identity owner
 * with each call of that session's tree: start and end time, tool, the target host only, the resource key, the
 * outcome and the Workflow step. Never a URL path or query, a call id, an owner or any other id. Another user and
 * an admin get NOT_FOUND; a managed session is refused with IDENTITY_TOKEN_NOT_IDENTITY_TREE. The owner and the
 * tree come from the signed-in principal and the session's own root, never from a parameter. Synthetic values only.
 *
 * Run: node --test web/test/identity-tool-calls-portal.test.mjs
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
const VIEW_KEYS = ["endedAt", "host", "outcome", "resource", "startedAt", "step", "tool"];

// Sessions: ida (alice's identity tree), idc (its child), m1 (bob's managed session).
const SESSIONS = {
    ida: { root: "ida", identity: ALICE },
    idc: { root: "ida", identity: ALICE },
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

/** Store rows as the audit table holds them: ids, owner and the base URL with its path. */
const ROWS = [
    {
        callId: "call-canary-2", owner: ALICE, rootSessionId: "ida", sessionId: "wf-canary", runId: "run-canary", nodeExecutionId: "ne-canary",
        step: 2, tool: "example_query", resource: "other-api", baseUrl: "https://query.example.test/v2/query",
        outcome: "IDENTITY_OUTCOME_UNKNOWN", startedAt: "2026-12-03T17:05:00.000Z", endedAt: "2026-12-03T17:05:30.000Z",
    },
    {
        callId: "call-canary-1", owner: ALICE, rootSessionId: "ida", sessionId: "idc", runId: null, nodeExecutionId: null,
        step: null, tool: "example_rest", resource: "example-api", baseUrl: "https://api.example.test/contoso/Path-Canary/items",
        outcome: "ok", startedAt: "2026-12-03T17:00:00.000Z", endedAt: "2026-12-03T17:00:01.000Z",
    },
];

function fixture({ rows = ROWS, listFails = null } = {}) {
    const asked = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime._recordAudit = () => "recorded";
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
        listOwnerIdentityToolCalls: async (input) => {
            asked.push(input);
            if (listFails) throw listFails;
            return rows.filter((r) => same(r.owner, input.owner) && r.rootSessionId === input.rootSessionId).map((r) => ({ ...r }));
        },
        mgmt: { getSessionIdentity: async (id) => identityOf(id) },
    };
    return { runtime, asked };
}

async function rejectsWith(promise, { status, code } = {}) {
    let err;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, "expected a refusal");
    if (status) assert.equal(err.status, status, `status ${err.status} ${err.code}: ${err.message}`);
    if (code) assert.equal(err.code, code, err.message);
    return err;
}

test("IT-01 the operation is a session read on the session's identity-tool-calls route, inside the fixed error boundary", async () => {
    const { getOperation } = await import("pilotswarm-sdk/api");
    const op = getOperation("listIdentityToolCalls");
    assert.ok(op, "listIdentityToolCalls missing from the protocol");
    assert.deepEqual([op.access, op.method, op.path], ["session:read", "GET", "/sessions/:sessionId/identity-tool-calls"]);
    assert.deepEqual(Object.keys(op.params || {}), ["sessionId"]);
    assert.equal(op.params.sessionId.in, "path");
    assert.equal(IDENTITY_TOKEN_ROUTE_METHODS.has("listIdentityToolCalls"), true);
});

test("IT-02 the owner sees the calls of the session's tree, newest first, as times, tool, host, resource, outcome and step only", async () => {
    const { runtime, asked } = fixture();
    for (const sessionId of ["ida", "idc"]) {
        const res = await runtime.call("listIdentityToolCalls", { sessionId }, as(ALICE));
        assert.deepEqual(Object.keys(res), ["calls"]);
        assert.deepEqual(res.calls, [
            { startedAt: "2026-12-03T17:05:00.000Z", endedAt: "2026-12-03T17:05:30.000Z", tool: "example_query", host: "query.example.test",
                resource: "other-api", outcome: "IDENTITY_OUTCOME_UNKNOWN", step: 2 },
            { startedAt: "2026-12-03T17:00:00.000Z", endedAt: "2026-12-03T17:00:01.000Z", tool: "example_rest", host: "api.example.test",
                resource: "example-api", outcome: "ok", step: null },
        ]);
        for (const call of res.calls) assert.deepEqual(Object.keys(call).sort(), VIEW_KEYS);
        const text = JSON.stringify(res);
        for (const leak of ["canary", "Canary", "contoso", "/v2/query", "oid-alice", "entra", "callId", "owner", "sessionId", "runId"]) {
            assert.ok(!text.includes(leak), `no ${leak} in the answer`);
        }
    }
    // A child session reads its whole tree: the transport is asked for the root.
    assert.deepEqual(asked, [{ owner: ALICE, rootSessionId: "ida" }, { owner: ALICE, rootSessionId: "ida" }]);
});

test("IT-03 the owner and the tree come from the signed-in principal and the session, never from parameters", async () => {
    const { runtime, asked } = fixture();
    await runtime.call("listIdentityToolCalls", { sessionId: "idc", owner: BOB, rootSessionId: "m1", limit: 5000 }, as(ALICE));
    assert.deepEqual(asked, [{ owner: ALICE, rootSessionId: "ida" }]);
});

test("IT-04 another user and an admin get NOT_FOUND, and the transport is not asked", async () => {
    const { runtime, asked } = fixture();
    for (const ctx of [as(BOB), as(ADA, "admin")]) {
        for (const sessionId of ["ida", "idc"]) {
            await rejectsWith(runtime.call("listIdentityToolCalls", { sessionId }, ctx), { status: 404, code: "NOT_FOUND" });
        }
    }
    await rejectsWith(runtime.call("listIdentityToolCalls", { sessionId: "nope" }, as(ALICE)), { status: 404, code: "NOT_FOUND" });
    await rejectsWith(runtime.call("listIdentityToolCalls", { sessionId: "" }, as(ALICE)), { code: "NOT_FOUND" });
    assert.deepEqual(asked, []);
});

test("IT-05 a managed session is refused with IDENTITY_TOKEN_NOT_IDENTITY_TREE, also for its owner", async () => {
    const { runtime, asked } = fixture();
    await rejectsWith(runtime.call("listIdentityToolCalls", { sessionId: "m1" }, as(BOB)), { status: 400, code: "IDENTITY_TOKEN_NOT_IDENTITY_TREE" });
    assert.deepEqual(asked, []);
});

test("IT-06 identity sessions off: refused; a store failure leaves as a fixed error with nothing of its message", async () => {
    const saved = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "0";
    try {
        const { runtime, asked } = fixture();
        await rejectsWith(runtime.call("listIdentityToolCalls", { sessionId: "ida" }, as(ALICE)), { code: "IDENTITY_SESSIONS_DISABLED" });
        assert.deepEqual(asked, []);
    } finally {
        process.env.PILOTSWARM_IDENTITY_SESSIONS = saved;
    }
    const { runtime } = fixture({ listFails: new Error("relation identity_tool_calls at db-canary.internal does not exist") });
    const err = await rejectsWith(runtime.call("listIdentityToolCalls", { sessionId: "ida" }, as(ALICE)), { status: 500, code: "INTERNAL_ERROR" });
    assert.ok(!String(err.message).includes("canary"));
});

test("IT-07 an owner with no recorded calls gets an empty list", async () => {
    const { runtime } = fixture({ rows: [] });
    assert.deepEqual(await runtime.call("listIdentityToolCalls", { sessionId: "ida" }, as(ALICE)), { calls: [] });
});
