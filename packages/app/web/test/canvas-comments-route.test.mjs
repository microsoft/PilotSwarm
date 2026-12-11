// The canvas comment route, bearer deployment (dev auth provider): exact
// portal Origin, JSON only, the deployment's normal authentication, and the
// CommentResult answer shape. The proxy deployment has its own file
// (canvas-comments-route-proxy.test.mjs) because the auth provider is chosen
// once per process.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startCommentServer, ROUTE } from "./canvas-comments-route-harness.mjs";

const CORS_ORIGIN = "https://client.example.com";
const LINK_ORIGINS = "Corp=https://corp.example.com,Vpn=https://vpn.example.com";
let h;
before(async () => {
    h = await startCommentServer({
        PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true",
        PORTAL_API_CORS_ALLOWED_ORIGINS: JSON.stringify([CORS_ORIGIN]),
        PORTAL_LINK_ORIGINS: LINK_ORIGINS,
    });
});
after(async () => { await h?.close(); });

const alice = { authorization: "Bearer dev:alice" };
const bob = { authorization: "Bearer dev:bob" };
const FORBIDDEN = { ok: false, code: "FORBIDDEN" };

test("the portal's own origin passes and the answer is the CommentResult itself", async () => {
    const before = h.calls.length;
    const res = await h.post(ROUTE, { headers: alice });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, threads: [], nextAfter: null, me: { canComment: true } });
    assert.equal(h.calls.length, before + 1);
    assert.deepEqual(h.calls.at(-1).request, { op: "list", slot: 1 });
    assert.equal(h.calls.at(-1).principal.subject, "alice");
});

test("a missing, null or foreign Origin is refused with 403 FORBIDDEN before any operation", async () => {
    const before = h.calls.length;
    for (const origin of [null, "null", "https://evil.example.com", CORS_ORIGIN, `http://127.0.0.1:${h.port + 1}`,
        `http://localhost:${h.port}`, `https://127.0.0.1:${h.port}`, `${h.base}/`, `${h.base}.evil.example`]) {
        const res = await h.post(ROUTE, { origin, headers: alice });
        assert.equal(res.status, 403, String(origin));
        assert.equal(res.json?.ok, false);
        assert.equal(res.json?.code, "FORBIDDEN");
        assert.equal(typeof res.json?.error, "string");
    }
    // Without credentials too: the origin refusal comes first.
    const anon = await h.post(ROUTE, { origin: "https://evil.example.com" });
    assert.equal(anon.status, 403);
    assert.deepEqual({ ok: anon.json.ok, code: anon.json.code }, FORBIDDEN);
    assert.equal(h.calls.length, before, "no operation ran");
});

test("behind a proxy, the forwarded host and scheme name the portal origin", async () => {
    const forwarded = { ...alice, "x-forwarded-host": "portal.example.com", "x-forwarded-proto": "https" };
    assert.equal((await h.post(ROUTE, { origin: "https://portal.example.com", headers: forwarded })).status, 200);
    assert.equal((await h.post(ROUTE, { origin: "http://portal.example.com", headers: forwarded })).status, 403, "scheme must match");
    assert.equal((await h.post(ROUTE, { origin: h.base, headers: forwarded })).status, 403, "the inner address is not the portal origin then");
});

test("another configured portal name (PORTAL_LINK_ORIGINS) is still another origin", async () => {
    // A browser on that name addresses the portal by that name, so its own request origin matches there.
    assert.equal((await h.post(ROUTE, { origin: "https://vpn.example.com", headers: alice })).status, 403);
    const there = { ...alice, "x-forwarded-host": "vpn.example.com", "x-forwarded-proto": "https" };
    assert.equal((await h.post(ROUTE, { origin: "https://vpn.example.com", headers: there })).status, 200);
});

test("the Origin is checked before the body is parsed; parser failures answer in CommentResult shape", async () => {
    const before = h.calls.length;
    const foreignBroken = await h.post(ROUTE, { origin: "https://evil.example.com", headers: alice, raw: "{oops" });
    assert.equal(foreignBroken.status, 403);
    assert.equal(foreignBroken.json.code, "FORBIDDEN");
    const foreignHuge = await h.post(ROUTE, { origin: "https://evil.example.com", headers: alice, raw: JSON.stringify({ text: "x".repeat(300_000) }) });
    assert.equal(foreignHuge.status, 403);
    const broken = await h.post(ROUTE, { headers: alice, raw: "{oops" });
    assert.equal(broken.status, 400);
    assert.deepEqual({ ok: broken.json.ok, code: broken.json.code }, { ok: false, code: "INVALID_REQUEST" });
    const huge = await h.post(ROUTE, { headers: alice, raw: JSON.stringify({ op: "list", slot: 1, text: "x".repeat(300_000) }) });
    assert.equal(huge.status, 413);
    assert.deepEqual({ ok: huge.json.ok, code: huge.json.code }, { ok: false, code: "TOO_LARGE" });
    assert.equal(h.calls.length, before);
});

test("JSON only: another content type or a non-object body is refused", async () => {
    const before = h.calls.length;
    const text = await h.post(ROUTE, { headers: { ...alice, "content-type": "text/plain" }, raw: JSON.stringify({ op: "list", slot: 1 }) });
    assert.equal(text.status, 415);
    assert.equal(text.json.code, "INVALID_REQUEST");
    const form = await h.post(ROUTE, { headers: { ...alice, "content-type": "application/x-www-form-urlencoded" }, raw: "op=list&slot=1" });
    assert.equal(form.status, 415);
    const list = await h.post(ROUTE, { headers: alice, raw: "[1,2]" });
    assert.equal(list.status, 400);
    assert.equal(list.json.code, "INVALID_REQUEST");

    assert.equal(h.calls.length, before);
});

test("normal authentication applies at the portal origin", async () => {
    const none = await h.post(ROUTE);
    assert.equal(none.status, 401);
    const bad = await h.post(ROUTE, { headers: { authorization: "Bearer dev:nobody" } });
    assert.equal(bad.status, 401);
});

test("session read gate and comment writer check, as CommentResult refusals", async () => {
    const stranger = await h.post(ROUTE, { headers: bob });
    assert.equal(stranger.status, 404);
    assert.equal(stranger.json.ok, false);
    assert.equal(stranger.json.code, "NOT_FOUND");
    const readerList = await h.post("/api/v1/sessions/shared/canvas-comments", { headers: bob });
    assert.equal(readerList.status, 200);
    const readerCreate = await h.post("/api/v1/sessions/shared/canvas-comments", {
        headers: bob, body: { op: "create", slot: 1, tid: "t1", anchor: {}, quote: "q", rev: 1, text: "hi" },
    });
    assert.equal(readerCreate.status, 403);
    assert.equal(readerCreate.json.code, "FORBIDDEN");
});

test("an operation refusal from the SDK keeps its body and maps its status", async () => {
    try {
        for (const [code, status] of [["CONFLICT", 409], ["NOT_FOUND", 404], ["OPTED_OUT", 409], ["QUOTA", 409], ["TOO_LARGE", 413], ["INVALID_REQUEST", 400], ["FORBIDDEN", 403]]) {
            h.state.answer = { ok: false, code, error: "nope", changed: ["t1"] };
            const res = await h.post(ROUTE, { headers: alice });
            assert.equal(res.status, status, code);
            assert.deepEqual(res.json, h.state.answer);
        }
    } finally {
        h.state.answer = null;
    }
});

test("an invalid session id never reaches the runtime", async () => {
    const before = h.calls.length;
    const res = await h.post("/api/v1/sessions/a..b/canvas-comments", { headers: alice });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "INVALID_REQUEST");
    assert.equal(h.calls.length, before);
});

test("the legacy /api/rpc dispatcher does not expose comment operations", async () => {
    const before = h.calls.length;
    const res = await h.post("/api/rpc", { headers: alice, body: { method: "canvasComments", params: { sessionId: "private", request: { op: "list", slot: 1 } } } });
    assert.notEqual(res.status, 200);
    assert.equal(h.calls.length, before);
});

test("the bootstrap advertises the feature", async () => {
    const response = await fetch(`${h.base}/api/v1/bootstrap`, { headers: alice });
    assert.equal((await response.json()).canvasComments, true);
});
