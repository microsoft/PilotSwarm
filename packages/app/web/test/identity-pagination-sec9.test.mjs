/**
 * SEC-9 (Security review of identity sessions, item 1 "Session discovery"), portal REST listing:
 * visibility is applied BEFORE hasMore / the next cursor are decided. A page whose remaining
 * catalog rows are all another identity's sessions answers byte-identically to a catalog that
 * simply ends there (hasMore false, no nextCursor), so a hidden-only tail is not an oracle.
 *
 * Run: node --test web/test/identity-pagination-sec9.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { PortalRuntime } from "../runtime.js";
import { createApiRouter } from "../api/router.js";

const ALICE = { provider: "dev", subject: "alice" };
const BOB = { provider: "dev", subject: "bob" };

// kind: m = managed (bob's, shared), a = alice's identity session (hidden from bob).
function rowsOf(plan) {
    let t = 1_700_000_100_000;
    return plan.map((kind, i) => {
        const sessionId = `${kind}-${String(i).padStart(2, "0")}`;
        const identity = kind === "a" ? { ...ALICE } : null;
        return {
            sessionId, rootSessionId: sessionId, parentSessionId: null, state: "idle",
            owner: identity ? { ...ALICE } : { ...BOB }, visibility: identity ? "private" : "shared_write", isSystem: false,
            identityMode: identity ? "user" : "managed", identity, identityOwner: identity ? { ...identity } : null,
            updatedAt: (t -= 1000),
        };
    });
}

/** A portal runtime over a keyset source (updated_at DESC, session_id DESC) whose cursor is its last raw row. */
function runtimeOver(rows) {
    const reads = [];
    const after = (c) => (r) => r.updatedAt < c.updatedAt || (r.updatedAt === c.updatedAt && r.sessionId < c.sessionId);
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.transport = {
        getSessionAccess: async () => null,
        getSessionIdentities: async () => new Map(),
        recordAuthzAudit: async () => {},
        mgmt: {
            getSessionIdentities: async () => new Map(),
            listSessionsPage: async (opts = {}) => {
                reads.push(opts);
                const limit = opts.limit ?? 50;
                const pool = opts.cursor ? rows.filter(after(opts.cursor)) : rows;
                const page = pool.slice(0, limit);
                const last = page[page.length - 1];
                const hasMore = pool.length > limit;
                return { sessions: page.map((r) => ({ ...r })), hasMore, ...(hasMore && last ? { nextCursor: { updatedAt: last.updatedAt, sessionId: last.sessionId } } : {}) };
            },
        },
    };
    return { runtime, reads };
}

async function serve(runtime, principal) {
    const app = express();
    app.use(express.json());
    const requireAuth = (req, _res, next) => {
        req.auth = { principal, authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } };
        next();
    };
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    const server = http.createServer(app);
    await new Promise((done) => server.listen(0, done));
    const base = `http://localhost:${server.address().port}/api/v1`;
    return {
        list: async (query) => {
            const res = await fetch(`${base}/management/sessions?${new URLSearchParams(query)}`);
            return { status: res.status, text: await res.text() };
        },
        close: () => new Promise((done) => server.close(done)),
    };
}

test("SEC9-P10 REST: exactly `limit` visible rows then a hidden-only tail answers byte-identically to end-of-list", async () => {
    // Two rows bob sees, then alice's identity sessions spanning several source pages.
    const withTail = rowsOf(["m", "m", "a", "a", "a", "a", "a"]);
    const tail = runtimeOver(withTail);
    const ended = runtimeOver(withTail.slice(0, 2));
    const a = await serve(tail.runtime, BOB);
    const b = await serve(ended.runtime, BOB);
    try {
        const got = await a.list({ limit: "2" });
        const reference = await b.list({ limit: "2" });
        assert.equal(got.status, 200);
        const body = JSON.parse(got.text);
        assert.deepEqual(body.result.sessions.map((r) => r.sessionId), ["m-00", "m-01"]);
        assert.equal(body.result.hasMore, false, "a hidden-only tail is end of list");
        assert.equal("nextCursor" in body.result, false, "no cursor at end of list");
        assert.equal(got.text, reference.text, "byte-identical to a source that simply ends");
        assert.ok(tail.reads.length >= 3, `the hidden tail spans several source pages (${tail.reads.length} reads)`);
        for (const r of withTail.slice(2)) assert.equal(got.text.includes(r.sessionId), false, `hidden id ${r.sessionId} leaked`);
    } finally {
        await a.close();
        await b.close();
    }
});

test("SEC9-P11 REST: visible, hidden, then one more visible row later → hasMore, cursor = last returned row, then end", async () => {
    const rows = rowsOf(["m", "m", "a", "a", "a", "m", "a"]);
    const { runtime } = runtimeOver(rows);
    const api = await serve(runtime, BOB);
    try {
        const first = JSON.parse((await api.list({ limit: "2" })).text).result;
        assert.deepEqual(first.sessions.map((r) => r.sessionId), ["m-00", "m-01"]);
        assert.equal(first.hasMore, true);
        assert.deepEqual(first.nextCursor, { updatedAt: rows[1].updatedAt, sessionId: "m-01" });
        const secondText = (await api.list({ limit: "2", cursor: JSON.stringify(first.nextCursor) })).text;
        const second = JSON.parse(secondText).result;
        assert.deepEqual(second.sessions.map((r) => r.sessionId), ["m-05"]);
        assert.equal(second.hasMore, false);
        assert.equal("nextCursor" in second, false);
        for (const r of rows.filter((x) => x.identityMode === "user")) assert.equal(secondText.includes(r.sessionId), false);
    } finally {
        await api.close();
    }
});
