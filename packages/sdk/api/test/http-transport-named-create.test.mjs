/**
 * START-ID T7 for the portal's sender: HttpApiTransport (what the portal UI and the host's API mode use). A named
 * identity (the picker's identityId, or identity) goes only on the named create operation, once; an old build, 405,
 * 5xx or an absent or wrong echo is 503 IDENTITY_BIND_CHECK_UNAVAILABLE with no view released and nothing else sent;
 * authentication challenges and documented identity refusals pass through; omission stays on the ordinary operation.
 *
 * Run: node --test api/test/http-transport-named-create.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { HttpApiTransport } from "../src/http-api-transport.js";
import { countingStore, NAMED_ROUTES, ORDINARY_ROUTES, startStubReceiver } from "../../test/helpers/stub-receiver.mjs";

const CREATES = [
    ["createSession", NAMED_ROUTES.createSessionWithIdentity, ORDINARY_ROUTES.createSession, (tr, o) => tr.createSession(o)],
    ["createSessionForAgent", NAMED_ROUTES.createSessionForAgentWithIdentity, ORDINARY_ROUTES.createSessionForAgent, (tr, o) => tr.createSessionForAgent("reader", { initialPrompt: "hi", ...o })],
    ["createSessionForWorkflow", NAMED_ROUTES.createSessionForWorkflowWithIdentity, ORDINARY_ROUTES.createSessionForWorkflow, (tr, o) => tr.createSessionForWorkflow("pkg/wf", o)],
];

async function outcome(promise) {
    try { return { value: await promise }; } catch (error) { return { error }; }
}

test("portal transport: unsupported or indeterminate outcomes are 503 after one request on the named route; no view, nothing else sent", async (t) => {
    for (const behavior of ["old-build", "405", "5xx", "echo-absent", "echo-wrong", "pre-existing"]) {
        for (const [name, named, , create] of CREATES) {
            for (const selector of [{ identityId: "as-me" }, { identity: "as-me" }]) {
                const seeded = countingStore({ "existing-1": { sessionId: "existing-1", identityId: "default", title: "kept" } });
                const before = seeded.bytes("existing-1");
                const stub = await startStubReceiver({ behavior, echo: "default", store: seeded });
                t.after(stub.close);
                const got = await outcome(create(new HttpApiTransport({ apiUrl: stub.url }), selector));
                assert.equal(got.error?.code, "IDENTITY_BIND_CHECK_UNAVAILABLE", `${name} ${behavior}`);
                assert.equal(got.error?.status, 503);
                assert.deepEqual(stub.requests.map((r) => r.path), [named], `${name} ${behavior}: one request, the named route`);
                const body = JSON.parse(stub.requests[0].body);
                assert.equal(body.identity, "as-me");
                assert.equal(Object.hasOwn(body, "identityId"), false);
                const { deletes, renames, sends, orchestrations, updates } = stub.store.counts;
                assert.deepEqual({ deletes, renames, sends, orchestrations, updates }, { deletes: 0, renames: 0, sends: 0, orchestrations: 0, updates: 0 });
                // TEST-2: the refusal carries no session reference, and a pre-existing session is left exactly as it was.
                assert.doesNotMatch(JSON.stringify({ message: got.error.message, ...got.error }), /stub-\d|existing-1/, `${name} ${behavior}: no reference in the error`);
                if (["old-build", "405", "5xx", "pre-existing"].includes(behavior)) assert.equal(stub.store.counts.writes, 0, `${name} ${behavior}: no session written`);
                assert.equal(seeded.bytes("existing-1"), before, `${name} ${behavior}: the pre-existing session is unchanged`);
            }
        }
    }
});

test("portal transport: pass-through of authentication challenges and documented identity refusals; compatible binds the name; omission is ordinary", async (t) => {
    for (const [name, named, ordinary, create] of CREATES) {
        for (const [behavior, code] of [["auth-401", "UNAUTHORIZED"], ["auth-403", "FORBIDDEN"], ["identity-refusal", "IDENTITY_NOT_BINDABLE"]]) {
            const stub = await startStubReceiver({ behavior });
            t.after(stub.close);
            const got = await outcome(create(new HttpApiTransport({ apiUrl: stub.url }), { identityId: "as-me" }));
            assert.equal(got.error?.code, code, `${name} ${behavior}`);
            assert.equal(stub.requests.length, 1);
        }
        const ok = await startStubReceiver({ behavior: "compatible" });
        t.after(ok.close);
        const view = (await outcome(create(new HttpApiTransport({ apiUrl: ok.url }), { identityId: "default" }))).value;
        assert.equal(view?.identityId, "default", `${name}: the literal name`);
        assert.deepEqual(ok.requests.map((r) => r.path), [named]);
        const plain = await startStubReceiver({ behavior: "old-build", defaultIdentity: "work" });
        t.after(plain.close);
        assert.equal((await outcome(create(new HttpApiTransport({ apiUrl: plain.url }), {}))).value?.identityId, "work", name);
        assert.deepEqual(plain.requests.map((r) => r.path), [ordinary]);
    }
});

// ─── SEC-2: the raw options are read before an operation is chosen or serialized ─────────────────────────────────

test("SEC-2 portal transport, real serializer: undefined, mixed, retired and override selectors send nothing; one literal name is one named request; omission is one ordinary request", async (t) => {
    for (const [name, named, ordinary, create] of CREATES) {
        for (const [label, selector, code] of [
            ["identity undefined", { identity: undefined }, "IDENTITY_SELECTOR_INVALID"],
            ["identityId undefined", { identityId: undefined }, "IDENTITY_SELECTOR_INVALID"],
            ["identity null", { identity: null }, "IDENTITY_SELECTOR_INVALID"],
            ["mixed", { identity: "as-me", identityId: "as-me" }, "IDENTITY_SELECTOR_CONFLICT"],
            ["mixed, different", { identity: "as-me", identityId: "work" }, "IDENTITY_SELECTOR_CONFLICT"],
            ["retired", { identityMode: "user" }, "IDENTITY_SELECTOR_INVALID"],
            ["retired with a name", { identity: "as-me", identityMode: "user" }, "IDENTITY_SELECTOR_INVALID"],
            ["owner override", { identity: "as-me", owner: { provider: "x", subject: "y" } }, "IDENTITY_SELECTOR_INVALID"],
            ["bind-context override", { identityBindContext: { surface: "portal" } }, "IDENTITY_SELECTOR_INVALID"],
            ["malformed", { identity: "As Me" }, "IDENTITY_SELECTOR_INVALID"],
            ["other spelling", { identity_id: "as-me" }, "IDENTITY_SELECTOR_INVALID"],
        ]) {
            const stub = await startStubReceiver({ behavior: "compatible" });
            t.after(stub.close);
            const got = await outcome(create(new HttpApiTransport({ apiUrl: stub.url }), selector));
            assert.equal(got.error?.code, code, `${name} ${label}: ${got.error?.message}`);
            assert.deepEqual(stub.requests, [], `${name} ${label}: no request`);
        }
        for (const [selector, path, sent] of [[{ identity: "default" }, named, "default"], [{ identityId: "as-me" }, named, "as-me"], [{}, ordinary, undefined]]) {
            const stub = await startStubReceiver({ behavior: "compatible" });
            t.after(stub.close);
            assert.ifError((await outcome(create(new HttpApiTransport({ apiUrl: stub.url }), selector))).error);
            assert.deepEqual(stub.requests.map((r) => r.path), [path], `${name} ${JSON.stringify(selector)}`);
            const body = JSON.parse(stub.requests[0].body || "{}");
            assert.equal(body.identity, sent);
            for (const key of ["identityId", "identityMode", "owner"]) assert.equal(Object.hasOwn(body, key), false, `${name}: no ${key} on the wire`);
        }
    }
});

test("SEC-2 raw ApiClient.call (the generated op methods): a create operation's selector is checked before serialization, so nothing is silently dropped", async (t) => {
    const { ApiClient } = await import("../src/api-client.js");
    for (const [op, params, code] of [
        ["createSessionWithIdentity", { identity: "as-me", identityId: "as-me" }, "IDENTITY_SELECTOR_CONFLICT"],
        ["createSessionWithIdentity", { identity: "as-me", identityMode: "user" }, "IDENTITY_SELECTOR_INVALID"],
        ["createSessionWithIdentity", {}, "IDENTITY_SELECTOR_INVALID"],
        ["createSessionWithIdentity", { identityId: "as-me" }, "IDENTITY_SELECTOR_INVALID"],
        ["createSessionForAgentWithIdentity", { agentName: "reader", identity: undefined }, "IDENTITY_SELECTOR_INVALID"],
        ["createSessionForWorkflowWithIdentity", { ref: "pkg/wf", identity: "as-me", owner: { subject: "x" } }, "IDENTITY_SELECTOR_INVALID"],
        ["createSession", { identity: "as-me" }, "IDENTITY_SELECTOR_INVALID"],
        ["createSession", { identityMode: "user" }, "IDENTITY_SELECTOR_INVALID"],
        ["createSessionForAgent", { agentName: "reader", identity: "as-me", identityId: "as-me" }, "IDENTITY_SELECTOR_CONFLICT"],
        ["createSessionForWorkflow", { ref: "pkg/wf", identityId: undefined }, "IDENTITY_SELECTOR_INVALID"],
    ]) {
        const stub = await startStubReceiver({ behavior: "compatible" });
        t.after(stub.close);
        const got = await outcome(new ApiClient({ apiUrl: stub.url }).call(op, params));
        assert.equal(got.error?.code, code, `${op} ${JSON.stringify(params)}: ${got.error?.message}`);
        assert.deepEqual(stub.requests, [], `${op} ${JSON.stringify(params)}: no request`);
    }
    // Controls: a named op with one name, an ordinary op with omission or the deprecated identityId, each one request.
    for (const [op, params] of [["createSessionWithIdentity", { identity: "as-me" }], ["createSession", {}], ["createSession", { identityId: "as-me" }]]) {
        const stub = await startStubReceiver({ behavior: "compatible" });
        t.after(stub.close);
        await outcome(new ApiClient({ apiUrl: stub.url }).call(op, params));
        assert.equal(stub.requests.length, 1, op);
    }
});
