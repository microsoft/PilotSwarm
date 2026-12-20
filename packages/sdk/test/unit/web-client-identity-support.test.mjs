/**
 * START-ID (item 6), T7: mixed versions. A new sender's explicit selection reaches only a writer that binds it.
 *
 * The sender cases wait for the named-create transport (the architect's ruling on the three routes,
 * team/arch/decisions/start-id-routes); they are pending until then. The stub receivers and the counting store they use
 * are checked now, so the harness is ready: each behavior answers as the plan says and counts every effect.
 *
 * Expected once the transport exists, for each stub (old build, 405, 5xx, echo absent, echo wrong, pre-existing):
 * exactly one request; no session written by the sender at any time for the old build, 405 and 5xx; no delete, rename,
 * prompt, update or retry; 503 IDENTITY_BIND_CHECK_UNAVAILABLE and no reference; a pre-existing session's bytes
 * unchanged. Authentication challenges and documented identity refusals pass through unchanged. A compatible receiver
 * binds exactly the requested name; true omission uses the ordinary route and binds the default on old and new builds.
 * The same matrix also runs against main f7efdc10a's real router, staged on the gate pod (OLD_ROUTER_TREE).
 *
 * Run: node --test test/unit/web-client-identity-support.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { countingStore, NAMED_ROUTES, ORDINARY_ROUTES, startStubReceiver } from "../helpers/stub-receiver.mjs";

const PENDING = "pending: the named-create transport waits for the architect's ruling (team/arch/decisions/start-id-routes)";

const post = async (url, path, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json(), headers: Object.fromEntries(res.headers) };
};

test("T7 harness: an old build refuses a named route (404) and a named /api/rpc method (400) and writes nothing", async (t) => {
    const stub = await startStubReceiver({ behavior: "old-build" });
    t.after(stub.close);
    for (const path of Object.values(NAMED_ROUTES)) {
        const got = await post(stub.url, path, { identity: "as-me" });
        assert.equal(got.status, 404, path);
        assert.equal(got.body.error.code, "NOT_FOUND");
    }
    const rpc = await post(stub.url, "/api/rpc", { method: "createSessionWithIdentity", params: { identity: "as-me" } });
    assert.equal(rpc.status, 400);
    assert.match(rpc.body.error.message, /Unsupported portal RPC method/);
    assert.equal(stub.store.counts.writes, 0);
    assert.equal(stub.requests.length, 4);
});

test("T7 harness: true omission on an ordinary route binds the default on every stub; every effect is counted", async (t) => {
    for (const behavior of ["old-build", "compatible", "5xx"]) {
        const stub = await startStubReceiver({ behavior, defaultIdentity: "work" });
        t.after(stub.close);
        const got = await post(stub.url, ORDINARY_ROUTES.createSession, {});
        assert.equal(got.status, 200, behavior);
        assert.equal(got.body.identityId, "work", behavior);
        assert.equal(stub.store.counts.writes, 1, behavior);
    }
});

test("T7 harness: the echo stubs, the pre-existing session and the compatible receiver answer as specified", async (t) => {
    const seeded = countingStore({ "existing-1": { sessionId: "existing-1", identityId: "default", title: "kept" } });
    const before = seeded.bytes("existing-1");
    for (const [behavior, expect] of [
        ["echo-absent", (b) => assert.equal(Object.hasOwn(b, "identityId"), false)],
        ["echo-wrong", (b) => assert.equal(b.identityId, "default")],
        ["pre-existing", (b) => { assert.equal(b.sessionId, "existing-1"); assert.equal(b.identityId, "default"); }],
        ["compatible", (b) => assert.equal(b.identityId, "as-me")],
    ]) {
        const stub = await startStubReceiver({ behavior, echo: "default", store: behavior === "pre-existing" ? seeded : countingStore() });
        t.after(stub.close);
        const got = await post(stub.url, NAMED_ROUTES.createSessionWithIdentity, { identity: "as-me" });
        assert.equal(got.status, 200, behavior);
        expect(got.body);
    }
    assert.equal(seeded.bytes("existing-1"), before, "the stub never mutates a pre-existing session");
    assert.equal(seeded.counts.writes, 0);
});

test("T7 harness: authentication challenges and a documented identity refusal keep their status and body", async (t) => {
    for (const [behavior, status, code] of [["auth-401", 401, "UNAUTHORIZED"], ["auth-403", 403, "FORBIDDEN"], ["identity-refusal", 403, "IDENTITY_NOT_BINDABLE"]]) {
        const stub = await startStubReceiver({ behavior });
        t.after(stub.close);
        const got = await post(stub.url, NAMED_ROUTES.createSessionWithIdentity, { identity: "as-me" });
        assert.equal(got.status, status, behavior);
        assert.equal(got.body.code ?? got.body.error?.code, code, behavior);
        if (behavior === "auth-401") assert.equal(got.headers["www-authenticate"], "Bearer");
        assert.equal(stub.store.counts.writes, 0);
    }
});

for (const behavior of ["old-build", "405", "5xx", "echo-absent", "echo-wrong", "pre-existing"]) {
    test(`T7 (pending) web client, MCP Web mode and CLI against "${behavior}": one request, no write/delete/rename/prompt/retry, 503, no reference`, { todo: PENDING }, () => {});
}
test("T7 (pending) pass-through: authentication challenges and documented identity refusals reach the caller unchanged", { todo: PENDING }, () => {});
test("T7 (pending) compatible route binds exactly the requested name; true omission binds the default on old and new builds", { todo: PENDING }, () => {});
test("T7 (pending) the matrix against main f7efdc10a's real router.js and server.js, staged as OLD_ROUTER_TREE", { todo: PENDING }, () => {});
