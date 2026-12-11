// Canvas comments in the portal runtime: the comment route's server half
// (design "Comment Operations" request rules, "Who may do what", "Security").
// The comment operations themselves are the SDK's; a fake transport stands in
// for the management client so these tests pin only what the runtime adds:
// the session read gate, the comment writer check on effective session
// access, the Workflow human-input refusal, the rate limit, the principal it
// passes on, the bootstrap advert, and the share door hiding cm/ rows.
import test from "node:test";
import assert from "node:assert/strict";
import { PortalRuntime } from "../runtime.js";

const OWNER = { provider: "dev", subject: "alice", displayName: "Alice Anderson", email: "alice@dev.local" };
const auth = (principal, role = "user") => ({ principal, authorization: { allowed: true, role, reason: "test", matchedGroups: [] } });
const ALICE = auth(OWNER);
const BOB = auth({ provider: "dev", subject: "bob", displayName: "Bob Baker", email: "bob@dev.local" });
const CAROL = auth({ provider: "dev", subject: "carol", displayName: "Carol Chen" });
const ADA = auth({ provider: "dev", subject: "ada", displayName: "Ada Admin" }, "admin");

// Session "readshare": Bob has a READ share. Session "writeshare": Bob has a
// WRITE share. Session "private": Alice only. "sharedread" is shared_read.
function snapshotFor(sessionId, viewer) {
    const viewerIsOwner = viewer.subject === "alice";
    const base = { rootSessionId: sessionId, isSystem: false, owner: OWNER, viewerIsOwner, viewerShareAccess: null, visibility: "private" };
    if (sessionId === "missing") return null;
    if (sessionId === "readshare") return { ...base, viewerShareAccess: viewer.subject === "bob" ? "read" : null };
    if (sessionId === "writeshare") return { ...base, viewerShareAccess: viewer.subject === "bob" ? "write" : null };
    if (sessionId === "sharedread") return { ...base, visibility: "shared_read" };
    // shared_write for everyone, but Bob holds a targeted READ share: the targeted grant wins.
    if (sessionId === "sharedwrite") return { ...base, visibility: "shared_write", viewerShareAccess: viewer.subject === "bob" ? "read" : null };
    return base;
}

function runtimeWith(transportOverrides = {}) {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime._recordAudit = () => {};
    runtime.authz = { ...runtime.authz, enforce: false };
    const calls = [];
    runtime.transport = {
        getSessionAccess: async (sessionId, viewer) => snapshotFor(sessionId, viewer),
        getWorkflowInputPolicy: async () => ({ canSendPrompt: true }),
        canvasComments: async (sessionId, request, principal, options) => {
            calls.push({ sessionId, request, principal, options });
            // An app-row policy that admits readers must not matter: the fake
            // accepts everything, so any refusal below is the runtime's.
            return { ok: true, echo: request.op };
        },
        canvasCommentsAvailable: () => true,
        ...transportOverrides,
    };
    return { runtime, calls };
}

const LIST = { op: "list", slot: 1 };
const CREATE = { op: "create", slot: 2, tid: "t1", anchor: { id: "a" }, quote: "q", rev: 1, text: "hello" };

test("passes the request and the signed-in principal, built as for canvas KV, to the transport", async () => {
    const { runtime, calls } = runtimeWith();
    assert.deepEqual(await runtime.canvasComments("private", CREATE, ALICE), { ok: true, echo: "create" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, "private");
    assert.deepEqual(calls[0].request, CREATE);
    assert.deepEqual(calls[0].principal, { kind: "user", provider: "dev", subject: "alice", isAdmin: false, label: "Alice Anderson" });
    await runtime.canvasComments("private", LIST, ADA);
    assert.equal(calls[1].principal.isAdmin, true, "a resource admin is marked admin");
});

test("a send carries the server-stamped sender; other operations carry none", async () => {
    const { runtime, calls } = runtimeWith();
    await runtime.canvasComments("private", { op: "send", slot: 1, batch: "b-1", items: [] }, ALICE);
    await runtime.canvasComments("private", { ...CREATE, send: { batch: "b-2" } }, ALICE);
    await runtime.canvasComments("private", CREATE, ALICE);
    assert.equal(calls[0].options.sender.subject, "alice");
    assert.equal(calls[0].options.sender.origin, "portal");
    assert.equal(calls[1].options.sender.subject, "alice");
    assert.equal(calls[2].options, undefined);
});

test("reads need session read; a stranger gets NOT_FOUND even while ownership enforcement is off", async () => {
    const { runtime, calls } = runtimeWith();
    await assert.rejects(runtime.canvasComments("private", LIST, BOB), (error) => error.code === "NOT_FOUND");
    await assert.rejects(runtime.canvasComments("missing", LIST, ALICE), (error) => error.code === "NOT_FOUND");
    assert.deepEqual(await runtime.canvasComments("readshare", LIST, BOB), { ok: true, echo: "list" });
    assert.deepEqual(await runtime.canvasComments("sharedread", { op: "get", slot: 1, tid: "t1" }, CAROL), { ok: true, echo: "get" });
    assert.equal(calls.length, 2);
});

test("a read sharer cannot create, reply, send or toggle, whatever the app's row policy says", async () => {
    const { runtime, calls } = runtimeWith();
    for (const request of [
        CREATE,
        { op: "reply", slot: 1, tid: "t1", rid: "r1", rev: 1, text: "x" },
        { op: "send", slot: 1, batch: "b1", items: [{ tid: "t1", rid: null }] },
        { op: "mode", slot: 1, on: true, rev: 1, expectRev: 0 },
        { op: "resolve", slot: 1, tid: "t1", resolved: true },
        { op: "edit", slot: 1, tid: "t1", text: "y", expectRev: 1 },
        { op: "delete", slot: 1, tid: "t1", expectRev: 1 },
        { op: "reconcile", slot: 1, batch: "b1", seq: 3 },
    ]) {
        await assert.rejects(runtime.canvasComments("readshare", request, BOB),
            (error) => error.code === "FORBIDDEN" && error.status === 403, request.op);
        await assert.rejects(runtime.canvasComments("sharedread", request, CAROL),
            (error) => error.code === "FORBIDDEN", `${request.op} on shared_read`);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await runtime.canvasComments("writeshare", CREATE, BOB), { ok: true, echo: "create" });
});

test("the agent-only reanchor op is refused for people", async () => {
    const { runtime, calls } = runtimeWith();
    await assert.rejects(runtime.canvasComments("private", { op: "reanchor", slot: 1, tid: "t1", anchor: {}, rev: 1 }, ALICE),
        (error) => error.code === "FORBIDDEN");
    assert.equal(calls.length, 0);
});

test("a session that refuses human input (Workflow agent state) refuses comment changes; reads still work", async () => {
    const { runtime, calls } = runtimeWith({
        getWorkflowInputPolicy: async () => ({ canSendPrompt: false, reason: "This session runs a Workflow agent step." }),
    });
    await assert.rejects(runtime.canvasComments("private", CREATE, ALICE),
        (error) => error.code === "FORBIDDEN" && /Workflow agent step/.test(error.message));
    assert.deepEqual(await runtime.canvasComments("private", LIST, ALICE), { ok: true, echo: "list" });
    assert.equal(calls.length, 1);
});

test("a failed Workflow input read fails closed for changes", async () => {
    const { runtime, calls } = runtimeWith({ getWorkflowInputPolicy: async () => { throw new Error("store down"); } });
    await assert.rejects(runtime.canvasComments("private", CREATE, ALICE), (error) => error.code === "FORBIDDEN");
    assert.equal(calls.length, 0);
});

test("malformed requests answer INVALID_REQUEST before any transport call", async () => {
    const { runtime, calls } = runtimeWith();
    for (const request of [null, "list", [], {}, { op: "nope", slot: 1 }, { op: "list", slot: 11 }, { op: "list", slot: "x" }, { op: "list" }]) {
        await assert.rejects(runtime.canvasComments("private", request, ALICE),
            (error) => error.code === "INVALID_REQUEST" && error.status === 400, JSON.stringify(request));
    }
    assert.equal(calls.length, 0);
});

test("changes are rate limited per viewer like canvas KV writes; reads are not", async () => {
    const { runtime } = runtimeWith();
    for (let i = 0; i < 10; i++) await runtime.canvasComments("private", CREATE, ALICE);
    await assert.rejects(runtime.canvasComments("private", CREATE, ALICE),
        (error) => error.code === "RATE_LIMITED" && error.status === 429);
    for (let i = 0; i < 20; i++) await runtime.canvasComments("private", LIST, ALICE);
});

test("the comment operation is not reachable through the generic dispatcher (/api/rpc)", async () => {
    const { runtime, calls } = runtimeWith();
    await assert.rejects(runtime.call("canvasComments", { sessionId: "private", request: LIST }, ALICE),
        /Unsupported portal RPC method/);
    assert.equal(calls.length, 0);
});

test("the bootstrap advertises canvasComments only when the transport can serve it", async () => {
    const yes = runtimeWith();
    assert.equal((await yes.runtime.getBootstrap()).canvasComments, true);
    const no = runtimeWith({ canvasCommentsAvailable: () => false });
    assert.equal((await no.runtime.getBootstrap()).canvasComments, false);
    const old = runtimeWith({ canvasCommentsAvailable: undefined });
    assert.equal((await old.runtime.getBootstrap()).canvasComments, false);
});

test("the share-link KV door never returns cm/ rows, even from a transport that would", async () => {
    const seen = [];
    const { runtime } = runtimeWith({
        resolveCanvasShareTokenHash: async () => ({ sessionId: "sess-9", slot: 1 }),
        readCanvasKvForLink: async (_sessionId, _slot, query) => {
            seen.push(query);
            return {
                entries: [{ key: "app/a", v: 1, rev: 1 }, { key: "cm/t/t1", v: { text: "secret" }, rev: 2 }, { key: "cm/mode", v: { on: true }, rev: 3 }],
                nextAfter: null, me: { relation: "link", canWrite: false }, policy: "owner",
            };
        },
    });
    const listed = await runtime.getCanvasShareKv("tok", {});
    assert.deepEqual(listed.entries.map((e) => e.key), ["app/a"]);
    for (const query of [{ key: "cm/t/t1" }, { prefix: "cm/" }, { prefix: "cm" }]) {
        const before = seen.length;
        const read = await runtime.getCanvasShareKv("tok", query);
        assert.deepEqual(read.entries.filter((e) => e.key.startsWith("cm/")), [], JSON.stringify(query));
        if (query.key) assert.equal(seen.length, before, "a cm/ key is not even asked for");
    }
});

test("a targeted read share wins over shared_write visibility for comment changes", async () => {
    const { runtime, calls } = runtimeWith();
    await assert.rejects(runtime.canvasComments("sharedwrite", CREATE, BOB), (error) => error.code === "FORBIDDEN");
    assert.deepEqual(await runtime.canvasComments("sharedwrite", CREATE, CAROL), { ok: true, echo: "create" },
        "without a targeted share, shared_write grants write");
    assert.equal(calls.length, 1);
});

test("without resolvable session access, comments are not found", async () => {
    const { runtime, calls } = runtimeWith({ getSessionAccess: undefined });
    await assert.rejects(runtime.canvasComments("private", LIST, ALICE), (error) => error.code === "NOT_FOUND");
    assert.equal(calls.length, 0);
});

test("the socket's comment read rule is the route's: enforced session read", async () => {
    const { runtime } = runtimeWith();
    assert.equal(await runtime.mayReadCanvasComments("private", ALICE), true);
    assert.equal(await runtime.mayReadCanvasComments("readshare", BOB), true);
    assert.equal(await runtime.mayReadCanvasComments("private", BOB), false, "a stranger, during dark launch too");
    assert.equal(await runtime.mayReadCanvasComments("missing", ALICE), false);
});

test("the share-link door never hands out a cm/ cursor", async () => {
    const { runtime } = runtimeWith({
        resolveCanvasShareTokenHash: async () => ({ sessionId: "sess-9", slot: 1 }),
        readCanvasKvForLink: async () => ({ entries: [{ key: "b/1", v: 1, rev: 1 }], nextAfter: "cm/t/zz", me: null, policy: "owner" }),
    });
    const read = await runtime.getCanvasShareKv("tok", {});
    assert.equal(read.nextAfter, null);
});

test("IC-1: an ordinary message may not use a canvas comment queue id (cm:...)", async () => {
    const sent = [];
    const { runtime } = runtimeWith({
        recordAuthzAudit: async () => {},
        mgmt: { getSession: async () => null },
        sendMessage: async (sessionId, prompt, options) => { sent.push({ sessionId, prompt, options }); },
    });
    for (const ids of [["cm:1:b-0000000001"], ["mine", "cm:"], ["cm:2:anything"]]) {
        await assert.rejects(runtime.call("sendMessage", { sessionId: "private", prompt: "hi", options: { clientMessageIds: ids } }, ALICE),
            (error) => error.code === "INVALID_REQUEST" && /cm:/.test(error.message), JSON.stringify(ids));
    }
    assert.equal(sent.length, 0, "nothing is queued");
    await runtime.call("sendMessage", { sessionId: "private", prompt: "hi", options: { clientMessageIds: ["c-1", "xcm:1"] } }, ALICE);
    assert.deepEqual(sent[0].options.clientMessageIds, ["c-1", "xcm:1"]);
});
