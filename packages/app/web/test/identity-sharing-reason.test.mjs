/**
 * Row 9b through the portal's real HTTP surface: the real PortalRuntime, the real /api/v1 router and the legacy RPC
 * error mapping. Access snapshots are the catalog's real applyIdentitySharing over synthetic rows; the transport (the
 * database edge) only records the calls that would change something.
 *
 * - An owner (or admin) who may see the session gets the typed 403 of its identity's current policy, equal to the
 *   decision getSessionAccess reports, never cached; no transport mutation happens.
 * - Narrowing to private, revoking a grant and removing a link stay open to the owner (cleanup).
 * - Hidden, unknown, deleted and revoked targets answer the byte-identical not-found, with no identity or policy field.
 * - An unresolved identity is IDENTITY_UNAVAILABLE; an ordinary permission denial stays FORBIDDEN.
 *
 * Run: node --test web/test/identity-sharing-reason.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { applyIdentitySharing } from "pilotswarm-sdk";
import { PortalRuntime } from "../runtime.js";
import { createApiRouter } from "../api/router.js";
import { createJsonRpcError } from "../server.js";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../../sdk/dist/identity-registry.js";

const CODE = "SHARING_DISABLED_BY_IDENTITY_POLICY";
const R1 = "Sharing is off for this example identity.";
const R2 = "Sharing stays off here: a new wording.";
const ALICE = { provider: "dev", subject: "alice" };
const BOB = { provider: "dev", subject: "bob" };
const CAROL = { provider: "dev", subject: "carol" };
const ADMIN = { provider: "dev", subject: "root" };

function deploy(reason) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Shared", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X Label", provider: ambientProvider(), policy: { sharing: "private", sharingDisabledReason: reason } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}

// x1: alice's tree of the private identity x, with a retained shared visibility and bob's retained read grant.
// d1: alice's tree of the shareable default, shared_read, no grant. y1: alice's tree of an identity no longer registered.
const ROWS = {
    x1: { identity: "x", owner: ALICE, visibility: "shared_read", grants: { bob: "read" } },
    d1: { identity: "default", owner: ALICE, visibility: "shared_read", grants: {} },
    y1: { identity: "gone", owner: ALICE, visibility: "private", grants: {} },
};
const same = (a, b) => Boolean(a && b && a.provider === b.provider && a.subject === b.subject);

function fixture() {
    const mutations = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: true, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    // Each row carries its stored name and the ambient pin; y1's name ("gone") is no longer registered, so it stays unresolved.
    const identityOf = (id) => (ROWS[id] ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: ROWS[id].identity, binding: "ambient" } : null);
    const record = (name) => async (...args) => { mutations.push([name, ...args]); return name === "resetCanvasShareLink" ? { token: "t" } : true; };
    runtime.transport = {
        // The catalog's snapshot: the raw stored facts with the identity's CURRENT policy applied (the real function).
        getSessionAccess: async (id, viewer) => {
            const row = ROWS[id];
            if (!row) return null;
            return applyIdentitySharing({
                rootSessionId: id, isSystem: false, visibility: row.visibility, owner: { ...row.owner },
                viewerIsOwner: same(row.owner, viewer), viewerShareAccess: row.grants[viewer?.subject] ?? null,
                identityMode: "default", identityOwner: null, viewerIsIdentityOwner: false,
            }, row.identity, "default", "ambient");
        },
        getSessionIdentity: async (id) => identityOf(id),
        getSessionIdentities: async (ids) => new Map((ids || []).filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])),
        recordAuthzAudit: async () => {},
        setSessionVisibility: record("setSessionVisibility"),
        grantSessionShare: record("grantSessionShare"),
        revokeSessionShare: record("revokeSessionShare"),
        listSessionShares: async () => [],
        resetCanvasShareLink: record("resetCanvasShareLink"),
        removeCanvasShareLink: record("removeCanvasShareLink"),
        mgmt: {
            getSession: async (id) => (ROWS[id] ? { sessionId: id, title: `secret title ${id}`, identityMode: "default" } : null),
            getSessionIdentity: async (id) => identityOf(id),
            getSessionIdentities: async (ids) => new Map((ids || []).filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])),
        },
    };
    return { runtime, mutations };
}

async function serve(runtime) {
    const requireAuth = (req, _res, next) => {
        const who = String(req.headers["x-test-user"] || "alice");
        const principal = { alice: ALICE, bob: BOB, carol: CAROL, root: ADMIN }[who];
        req.auth = { principal, authorization: { allowed: true, role: who === "root" ? "admin" : "user", reason: "test", matchedGroups: [] } };
        next();
    };
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const base = `http://localhost:${server.address().port}/api/v1`;
    const send = async (who, method, path, body) => {
        const response = await fetch(`${base}${path}`, {
            method, headers: { "content-type": "application/json", "x-test-user": who },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, cache: response.headers.get("cache-control"), text: await response.text() };
    };
    return { send, close: () => new Promise((done) => server.close(done)) };
}

const WIDEN = (id) => [
    ["PUT", `/sessions/${id}/visibility`, { visibility: "shared_read" }],
    ["PUT", `/sessions/${id}/visibility`, { visibility: "shared_write" }],
    ["POST", `/sessions/${id}/shares`, { user: { provider: "dev", subject: "carol" }, access: "read" }],
    ["POST", `/sessions/${id}/shares`, { user: { provider: "dev", subject: "bob" }, access: "write" }],
    ["POST", `/management/sessions/${id}/canvas-share-link/reset`, { slot: 1 }],
];

test("row 9b: the owner and an admin get the typed 403 equal to getSessionAccess's decision; nothing is sent; a reason-only change updates both", async (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy(R1);
    const { runtime, mutations } = fixture();
    const { send, close } = await serve(runtime);
    try {
        for (const reason of [R1, R2]) {
            deploy(reason);
            const access = await send("alice", "GET", "/sessions/x1/access");
            assert.equal(access.status, 200);
            assert.equal(access.cache, "private, no-store");
            const decision = JSON.parse(access.text).result.sharing;
            assert.deepEqual(decision, { allowed: false, reasonCode: CODE, reason });
            for (const who of ["alice", "root"]) {
                for (const [method, path, body] of WIDEN("x1")) {
                    const answer = await send(who, method, path, body);
                    assert.equal(answer.status, 403, `${who} ${path}`);
                    assert.equal(answer.cache, "private, no-store");
                    assert.equal(answer.text, JSON.stringify({ ok: false, code: CODE, error: reason, identityId: "x", identityLabel: "X Label", sharing: decision }));
                }
            }
            // The legacy RPC maps the same refusal to the same body.
            const error = await runtime.call("grantSessionShare", { sessionId: "x1", user: CAROL, access: "read" }, { principal: ALICE, authorization: { role: "user" } })
                .then(() => null, (e) => e);
            assert.deepEqual(createJsonRpcError(error), { status: 403, body: JSON.parse((await send("alice", ...WIDEN("x1")[2])).text) });
        }
        assert.deepEqual(mutations, [], "no share, visibility or link was sent");
    } finally {
        await close();
    }
});

test("row 9b: owner cleanup stays open on a no-sharing tree: narrowing to private, revoking, removing a link, listing shares", async (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy(R1);
    const { runtime, mutations } = fixture();
    const { send, close } = await serve(runtime);
    try {
        assert.equal((await send("alice", "PUT", "/sessions/x1/visibility", { visibility: "private" })).status, 200);
        assert.equal((await send("alice", "POST", "/sessions/x1/shares/revoke", { user: { provider: "dev", subject: "bob" } })).status, 200);
        assert.equal((await send("alice", "POST", "/management/sessions/x1/canvas-share-link/remove", { slot: 1 })).status, 200);
        assert.equal((await send("alice", "GET", "/sessions/x1/shares")).status, 200);
        assert.deepEqual(mutations.map(([name, , arg]) => [name, name === "setSessionVisibility" ? arg : undefined]), [
            ["setSessionVisibility", "private"], ["revokeSessionShare", undefined], ["removeCanvasShareLink", undefined],
        ]);
    } finally {
        await close();
    }
});

test("row 9b: hidden, revoked, unknown and deleted targets answer the byte-identical not-found: no identity, policy or title", async (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy(R1);
    const { runtime, mutations } = fixture();
    const { send, close } = await serve(runtime);
    try {
        const answers = [];
        // bob's read grant on x1 is retained but gives nothing while x is private; carol never had access; "gone-id" is
        // unknown; "deleted" has no access row (a soft-deleted session).
        for (const [who, id] of [["bob", "x1"], ["carol", "x1"], ["bob", "gone-id"], ["carol", "deleted"]]) {
            for (const [method, path, body] of [["GET", `/sessions/${id}`], ["GET", `/sessions/${id}/access`], ...WIDEN(id)]) {
                const answer = await send(who, method, path, body);
                answers.push(answer);
                assert.equal(answer.status, 404, `${who} ${method} ${path}: ${answer.text}`);
                assert.doesNotMatch(answer.text, /identity|sharing|X Label|secret title|SHARING_DISABLED/i);
            }
        }
        assert.equal(new Set(answers.map((a) => a.text)).size, 1, "every concealed answer is the same bytes");
        assert.ok(answers.every((a) => a.cache === "private, no-store"));
        assert.deepEqual(mutations, []);
    } finally {
        await close();
    }
});

test("row 9b: an unresolved identity is IDENTITY_UNAVAILABLE; an ordinary permission denial stays FORBIDDEN without a decision", async (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy(R1);
    const { runtime, mutations } = fixture();
    const { send, close } = await serve(runtime);
    try {
        const unresolved = await send("alice", "PUT", "/sessions/y1/visibility", { visibility: "shared_read" });
        assert.equal(unresolved.status, 409);
        assert.deepEqual(JSON.parse(unresolved.text), { ok: false, code: "IDENTITY_UNAVAILABLE", error: "Identity setup is incomplete.", fix: "Contact your administrator, then refresh." });
        // d1 is shareable and shared_read: bob may read it but is not its owner.
        const access = JSON.parse((await send("bob", "GET", "/sessions/d1/access")).text).result;
        assert.deepEqual(access.sharing, { allowed: true });
        const denied = await send("bob", "POST", "/sessions/d1/shares", { user: { provider: "dev", subject: "carol" }, access: "read" });
        assert.equal(denied.status, 403);
        const body = JSON.parse(denied.text);
        assert.equal(body.error.code, "FORBIDDEN");
        assert.equal(body.sharing, undefined);
        assert.equal(body.code, undefined);
        // The shareable tree's owner shares as before.
        assert.equal((await send("alice", "POST", "/sessions/d1/shares", { user: { provider: "dev", subject: "carol" }, access: "read" })).status, 200);
        assert.deepEqual(mutations.map(([name]) => name), ["grantSessionShare"]);
    } finally {
        await close();
    }
});

test("row 9b: a public canvas link of a hidden, unknown, removed or replaced token answers the same dead link; a shareable one opens", async (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy(R1);
    const { runtime } = fixture();
    const { createHash } = await import("node:crypto");
    const hash = (raw) => createHash("sha256").update(raw, "utf8").digest("hex");
    // The catalog's hash lookup (the database edge): x1's retained link, d1's current link; anything else is gone.
    const links = new Map([[hash("tok-x1"), { sessionId: "x1", slot: 1 }], [hash("tok-d1"), { sessionId: "d1", slot: 1 }]]);
    runtime.transport.resolveCanvasShareTokenHash = async (h) => links.get(h) ?? null;
    const answers = await Promise.all(["tok-x1", "tok-unknown", "tok-removed", "tok-replaced-old"].map((raw) => runtime.resolveCanvasShareToken(raw)));
    assert.deepEqual(answers, [null, null, null, null], "a private identity's link reads exactly like a link that does not exist");
    assert.deepEqual(await runtime.resolveCanvasShareToken("tok-d1"), { sessionId: "d1", slot: 1 });
});

test("row 9b with row 8: a sharing refusal is never IDENTITY_BINDING_IMMUTABLE; an identity selector on an allowed narrowing is row 8's 409", async (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy(R1);
    const { runtime, mutations } = fixture();
    const { send, close } = await serve(runtime);
    try {
        // A widening share that also names an identity: the policy refusal answers (403, typed), not the rebind guard.
        const widen = await send("alice", "PUT", "/sessions/x1/visibility", { visibility: "shared_read", identityId: "default" });
        assert.equal(widen.status, 403);
        assert.equal(JSON.parse(widen.text).code, "SHARING_DISABLED_BY_IDENTITY_POLICY");
        // A narrowing (allowed) that names an identity: row 8's refusal, with no sharing fields.
        const narrow = await send("alice", "PUT", "/sessions/x1/visibility", { visibility: "private", identityId: "default" });
        assert.equal(narrow.status, 409);
        const body = JSON.parse(narrow.text);
        assert.equal(body.code, "IDENTITY_BINDING_IMMUTABLE");
        assert.equal(body.sharing, undefined);
        assert.deepEqual(mutations, []);
    } finally {
        await close();
    }
});
