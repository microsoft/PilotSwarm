/**
 * START-ID (item 6), T7: mixed versions. A new sender's explicit selection reaches only a writer that binds it.
 *
 * The stub receivers and the counting store are checked first, so the harness is known to answer as the plan says.
 * Then the senders, for each stub (old build, 405, 5xx, echo absent, echo wrong, pre-existing):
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

// ── Senders: the web client and the web management client (MCP Web mode, the CLI and the portal use them) ──

import { pathToFileURL } from "node:url";
import { WebPilotSwarmClient } from "../../dist/web/web-client.js";
import { WebPilotSwarmManagementClient } from "../../dist/web/web-management-client.js";

/** Each explicit-selection sender: what it calls, and the named route it must use (and only it). */
const SENDERS = [
    ["web client createSession", NAMED_ROUTES.createSessionWithIdentity, (url, sel) => new WebPilotSwarmClient({ apiUrl: url }).createSession({ ...sel })],
    ["web client createSessionForAgent (title and initialPrompt)", NAMED_ROUTES.createSessionForAgentWithIdentity,
        (url, sel) => new WebPilotSwarmClient({ apiUrl: url }).createSessionForAgent("reader", { title: "t", initialPrompt: "hi", ...sel })],
    ["web management client createSessionForWorkflow", NAMED_ROUTES.createSessionForWorkflowWithIdentity,
        (url, sel) => new WebPilotSwarmManagementClient({ apiUrl: url }).createSessionForWorkflow("pkg/wf", { ...sel })],
];

async function outcome(promise) {
    try { return { value: await promise }; } catch (error) { return { error }; }
}

const noEffects = (stub, label) => {
    const { deletes, renames, sends, orchestrations, updates } = stub.store.counts;
    assert.deepEqual({ deletes, renames, sends, orchestrations, updates }, { deletes: 0, renames: 0, sends: 0, orchestrations: 0, updates: 0 }, label);
};

for (const behavior of ["old-build", "405", "5xx", "echo-absent", "echo-wrong", "pre-existing"]) {
    test(`T7 senders against "${behavior}": one request on the named route, no fallback, delete, rename, prompt or retry; 503 and no reference`, async (t) => {
        for (const [label, route, send] of SENDERS) {
            const seeded = countingStore({ "existing-1": { sessionId: "existing-1", identityId: "default", title: "kept" } });
            const before = seeded.bytes("existing-1");
            const stub = await startStubReceiver({ behavior, echo: "default", store: seeded });
            t.after(stub.close);
            const got = await outcome(send(stub.url, { identity: "as-me" }));
            assert.ok(got.error, `${label}: refused`);
            assert.equal(got.error.code, "IDENTITY_BIND_CHECK_UNAVAILABLE", `${label}: ${got.error.message}`);
            assert.equal(got.error.status, 503, label);
            assert.deepEqual(stub.requests.map((r) => `${r.method} ${r.path}`), [`POST ${route}`], `${label}: exactly one request, on the named route`);
            assert.equal(JSON.parse(stub.requests[0].body).identity, "as-me", label);
            assert.doesNotMatch(JSON.stringify({ message: got.error.message, ...got.error }), /stub-\d|existing-1/, `${label}: no session reference`);
            noEffects(stub, label);
            if (["old-build", "405", "5xx", "pre-existing"].includes(behavior)) assert.equal(stub.store.counts.writes, 0, `${label}: no session written at any time`);
            assert.equal(seeded.bytes("existing-1"), before, `${label}: a pre-existing session is unchanged`);
        }
    });
}

test("T7 pass-through: authentication challenges and documented identity refusals reach the caller unchanged, after one request", async (t) => {
    for (const [behavior, status, code] of [["auth-401", 401, "UNAUTHORIZED"], ["auth-403", 403, "FORBIDDEN"], ["identity-refusal", 403, "IDENTITY_NOT_BINDABLE"]]) {
        for (const [label, route, send] of SENDERS) {
            const stub = await startStubReceiver({ behavior });
            t.after(stub.close);
            const got = await outcome(send(stub.url, { identity: "as-me" }));
            assert.equal(got.error?.status, status, `${label} ${behavior}`);
            assert.equal(got.error?.code, code, `${label} ${behavior}`);
            assert.deepEqual(stub.requests.map((r) => r.path), [route], `${label} ${behavior}: one request`);
            assert.equal(stub.store.counts.writes, 0);
            noEffects(stub, `${label} ${behavior}`);
        }
    }
});

test("T7 compatible route binds exactly the requested name (a literal 'default' too); omission uses the ordinary route with no selector", async (t) => {
    for (const [label, route, send] of SENDERS) {
        for (const name of ["as-me", "default"]) {
            const stub = await startStubReceiver({ behavior: "compatible", defaultIdentity: "work" });
            t.after(stub.close);
            const got = await outcome(send(stub.url, { identity: name }));
            assert.ifError(got.error);
            assert.deepEqual(stub.requests.map((r) => r.path), [route], `${label} ${name}`);
            const body = JSON.parse(stub.requests[0].body);
            assert.equal(body.identity, name);
            for (const key of ["identityId", "identityMode"]) assert.equal(Object.hasOwn(body, key), false, `${label}: no ${key}`);
            assert.equal(stub.store.counts.writes, 1);
        }
        // A deprecated identityId option travels as the named op's identity (new clients never send identityId).
        const legacy = await startStubReceiver({ behavior: "compatible" });
        t.after(legacy.close);
        assert.ifError((await outcome(send(legacy.url, { identityId: "as-me" }))).error);
        assert.deepEqual(JSON.parse(legacy.requests[0].body).identity, "as-me", `${label}: deprecated identityId`);
        assert.equal(Object.hasOwn(JSON.parse(legacy.requests[0].body), "identityId"), false);
        for (const behavior of ["old-build", "compatible"]) {
            const stub = await startStubReceiver({ behavior, defaultIdentity: "work" });
            t.after(stub.close);
            assert.ifError((await outcome(send(stub.url, {}))).error, `${label} omission on ${behavior}`);
            assert.equal(stub.requests.length, 1);
            assert.equal(Object.values(ORDINARY_ROUTES).includes(stub.requests[0].path), true, `${label}: the ordinary route`);
            const body = JSON.parse(stub.requests[0].body || "{}"); // an all-default ordinary create sends no body
            for (const key of ["identity", "identityId", "identityMode"]) assert.equal(Object.hasOwn(body, key), false, `${label}: omission sends no ${key}`);
        }
    }
});

test("T7 a retired, mixed or malformed selector is refused by the sender itself: no request at all", async (t) => {
    for (const [label, , send] of SENDERS) {
        for (const [selector, code] of [
            [{ identityMode: "user" }, "IDENTITY_SELECTOR_INVALID"],
            [{ identity: "as-me", identityMode: "user" }, "IDENTITY_SELECTOR_INVALID"],
            [{ identity: "as-me", identityId: "as-me" }, "IDENTITY_SELECTOR_CONFLICT"],
            [{ identity: "As Me" }, "IDENTITY_SELECTOR_INVALID"],
            [{ identity: null }, "IDENTITY_SELECTOR_INVALID"],
        ]) {
            const stub = await startStubReceiver({ behavior: "compatible" });
            t.after(stub.close);
            const got = await outcome(send(stub.url, selector));
            assert.equal(got.error?.code, code, `${label} ${JSON.stringify(selector)}`);
            assert.equal(stub.requests.length, 0, `${label} ${JSON.stringify(selector)}: nothing sent`);
        }
    }
});

/**
 * The same senders against main f7efdc10a's real /api/v1 router (OLD_ROUTER_TREE: the tree stage-old-router.sh stages on
 * the gate pod), with a runtime that counts every call. Skipped where no such tree is staged.
 */
test("T7 against main f7efdc10a's real router: 404 before any runtime call, 503 to the caller, nothing written", { skip: process.env.OLD_ROUTER_TREE ? false : "OLD_ROUTER_TREE is not staged here" }, async (t) => {
    const tree = process.env.OLD_ROUTER_TREE;
    const { createApiRouter } = await import(pathToFileURL(`${tree}/packages/app/web/api/router.js`).href);
    const { createRequire } = await import("node:module");
    const express = createRequire(`${tree}/packages/app/web/api/router.js`)("express");
    const http = await import("node:http");
    const calls = [];
    const runtime = { call: async (name, params) => { calls.push(name); return { sessionId: "old-1", identityId: "default" }; } };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({ runtime, requireAuth: (req, _res, next) => { req.auth = { principal: { provider: "test", subject: "alice" }, authorization: { allowed: true, role: "user" } }; next(); } }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}`;
    for (const [label, , send] of SENDERS) {
        calls.length = 0;
        const got = await outcome(send(url, { identity: "as-me" }));
        assert.equal(got.error?.code, "IDENTITY_BIND_CHECK_UNAVAILABLE", label);
        assert.equal(got.error?.status, 503, label);
        assert.deepEqual(calls, [], `${label}: the old router reached no runtime operation`);
        const omitted = await outcome(send(url, {}));
        assert.ifError(omitted.error, `${label}: omission still works against the old build`);
        assert.equal(calls.length, 1, `${label}: omission is one ordinary create`);
        assert.match(calls[0], /^createSession(ForAgent|ForWorkflow)?$/, label);
    }
});
