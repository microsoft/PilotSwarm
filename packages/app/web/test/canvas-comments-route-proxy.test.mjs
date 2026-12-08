// The canvas comment route, proxy deployment: the proxy signs the person in
// and the browser sends no token, so the browser attaches the identity to
// ANY request it makes to the portal. The exact Origin check is what stops a
// canvas frame (Origin: null) or another site from commenting in the
// viewer's name.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startCommentServer, ROUTE } from "./canvas-comments-route-harness.mjs";

let h;
before(async () => {
    h = await startCommentServer({
        PORTAL_AUTH_PROVIDER: "proxy", PORTAL_AUTH_PROXY_MODE: "header", PORTAL_AUTH_PROXY_TRUST_HEADERS: "true",
        PORTAL_AUTHZ_DEFAULT_ROLE: "user",
    });
});
after(async () => { await h?.close(); });

const alice = { "x-forwarded-user": "alice", "x-forwarded-email": "alice@example.com" };
const CREATE = { op: "create", slot: 1, tid: "t1", anchor: {}, quote: "q", rev: 1, text: "hi" };

test("the portal origin passes with the proxy's identity", async () => {
    const res = await h.post(ROUTE, { headers: alice, body: CREATE });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(h.calls.at(-1).request, CREATE);
});

test("a canvas frame (Origin: null), another site, or no Origin cannot comment in the viewer's name", async () => {
    const before = h.calls.length;
    for (const origin of ["null", "https://evil.example.com", null, `http://localhost:${h.port}`]) {
        const res = await h.post(ROUTE, { origin, headers: alice, body: CREATE });
        assert.equal(res.status, 403, String(origin));
        assert.equal(res.json.ok, false);
        assert.equal(res.json.code, "FORBIDDEN");
    }
    assert.equal(h.calls.length, before);
});

test("a simple cross-site text/plain post (no preflight) is refused", async () => {
    const before = h.calls.length;
    const res = await h.post(ROUTE, { origin: "https://evil.example.com", headers: { ...alice, "content-type": "text/plain" }, raw: JSON.stringify(CREATE) });
    assert.equal(res.status, 403);
    assert.equal(h.calls.length, before);
});

test("the proxy's forwarded host and scheme name the portal origin", async () => {
    const forwarded = { ...alice, "x-forwarded-host": "portal.example.com", "x-forwarded-proto": "https" };
    assert.equal((await h.post(ROUTE, { origin: "https://portal.example.com", headers: forwarded })).status, 200);
    assert.equal((await h.post(ROUTE, { origin: "null", headers: forwarded })).status, 403);
});

test("without the proxy's identity the request is unauthenticated", async () => {
    assert.equal((await h.post(ROUTE)).status, 401);
});
