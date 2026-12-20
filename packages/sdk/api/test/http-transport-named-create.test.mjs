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
import { NAMED_ROUTES, ORDINARY_ROUTES, startStubReceiver } from "../../test/helpers/stub-receiver.mjs";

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
                const stub = await startStubReceiver({ behavior, echo: "default" });
                t.after(stub.close);
                const got = await outcome(create(new HttpApiTransport({ apiUrl: stub.url }), selector));
                assert.equal(got.error?.code, "IDENTITY_BIND_CHECK_UNAVAILABLE", `${name} ${behavior}`);
                assert.equal(got.error?.status, 503);
                assert.deepEqual(stub.requests.map((r) => r.path), [named], `${name} ${behavior}: one request, the named route`);
                const body = JSON.parse(stub.requests[0].body);
                assert.equal(body.identity, "as-me");
                assert.equal(Object.hasOwn(body, "identityId"), false);
                const { deletes, renames, sends } = stub.store.counts;
                assert.deepEqual({ deletes, renames, sends }, { deletes: 0, renames: 0, sends: 0 });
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
