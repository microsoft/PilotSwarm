/**
 * DEFAULT-ID (plan revision 6), portal: the sealed registry decides; PILOTSWARM_IDENTITY_SESSIONS is ignored; the
 * identity mode is default | user and the old "managed" input is refused before any compatibility default, admission
 * or provider lookup; a failed or old-valued identity read refuses the request.
 *
 * Run: node --test web/test/default-id.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PortalRuntime } from "../runtime.js";
import * as sdk from "pilotswarm-sdk";
import { stampTrustedInteractiveClient } from "../auth/client-restriction.js";

const ALICE = { provider: "dev", subject: "alice" };
const alice = { principal: stampTrustedInteractiveClient({ ...ALICE }), authorization: { role: "user" } };
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";

/** A portal runtime whose transport records every call and answers `snapshot` for every session. */
function fixture({ snapshot = (id) => ({ rootSessionId: id, isSystem: false, systemVisibility: null, visibility: "shared_write",
    viewerIsOwner: true, owner: { ...ALICE }, viewerShareAccess: null, identityMode: "default", identityOwner: null, viewerIsIdentityOwner: false }) } = {}) {
    const calls = [];
    const hit = (name, ...args) => calls.push([name, ...args]);
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.transport = {
        getSessionAccess: async (id) => { hit("getSessionAccess", id); return snapshot(id); },
        getSessionIdentity: async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id }),
        getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, { mode: "default", provider: null, subject: null, rootSessionId: id }])),
        recordAuthzAudit: async () => {},
        getSessionEvents: async (...a) => { hit("getSessionEvents", ...a); return []; },
        sendMessage: async (...a) => { hit("sendMessage", ...a); return { ok: true }; },
        createSession: async (opts) => { hit("createSession", opts); return { sessionId: "new-1" }; },
        createSessionForAgent: async (name, opts) => { hit("createSessionForAgent", name, opts); return { sessionId: "new-a" }; },
        createSessionForWorkflow: async (ref, opts) => { hit("createSessionForWorkflow", ref, opts); return { sessionId: "new-wf" }; },
        listCreatableAgents: async () => [{ name: "reader" }],
        mgmt: {
            getSession: async (id) => { hit("getSession", id); return { sessionId: id, rootSessionId: id, owner: { ...ALICE }, identityMode: "default", state: "idle" }; },
            getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, { mode: "default", provider: null, subject: null, rootSessionId: id }])),
            listSessionGroups: async () => [],
        },
    };
    return { runtime, calls };
}

test("DIDW-01 the portal's Run-as-me switch is the registry: PILOTSWARM_IDENTITY_SESSIONS=1 does not turn it on", (t) => {
    const saved = process.env[FLAG];
    t.after(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved; });
    for (const value of ["1", "true", "0", "garbage"]) {
        process.env[FLAG] = value;
        assert.equal(sdk.identitySessionsEnabled(process.env), false, `${FLAG}=${value}: no user identity is registered`);
    }
    assert.deepEqual(sdk.identityRegistry().ids(), ["default"], "the portal's registry is { default }");
    assert.equal("IDENTITY_SESSIONS_ENV" in sdk, false);
});

test("DIDW-02 createSession, createSessionForAgent and createSessionForWorkflow refuse identityMode managed before the transport", async () => {
    for (const [method, params] of [
        ["createSession", { model: "m", identityMode: "managed" }],
        ["createSession", { model: "m", identityMode: "managed", identityId: "default" }],
        ["createSessionForAgent", { agentName: "reader", identityMode: "managed" }],
        ["createSessionForWorkflow", { ref: "pkg/wf", identityMode: "managed" }],
    ]) {
        const { runtime, calls } = fixture();
        await assert.rejects(runtime.call(method, params, alice), (err) => {
            assert.equal(err.status, 400, `${method}: ${err.status} ${err.code} ${err.message}`);
            assert.ok(["INVALID_REQUEST", "IDENTITY_SELECTOR_INVALID"].includes(err.code), `${method}: ${err.code}`);
            return true;
        }, `${method} ${JSON.stringify(params)}`);
        assert.deepEqual(calls.filter(([name]) => name.startsWith("create")), [], `${method}: nothing created, queued or dispatched`);
    }
});

test("DIDW-03 an omitted identityMode and identityMode default create a default session", async () => {
    // START-ID: identityMode is retired (refused by presence, "default" included); omission is the default session.
    {
        const { runtime, calls } = fixture();
        await assert.rejects(runtime.call("createSession", { model: "m", identityMode: "default" }, alice), (err) => err.status === 400 && err.code === "IDENTITY_SELECTOR_INVALID");
        assert.deepEqual(calls.filter(([name]) => name.startsWith("create")), []);
    }
    for (const params of [{ model: "m" }]) {
        const { runtime, calls } = fixture();
        await runtime.call("createSession", params, alice);
        const created = calls.filter(([name]) => name === "createSession");
        assert.equal(created.length, 1, JSON.stringify(params));
        assert.notEqual(created[0][1].identityMode, "user");
        assert.notEqual(created[0][1].identityMode, "managed");
    }
});

test("DIDW-04 a failed or old-valued identity read refuses the request, never allows it", async () => {
    const base = (id) => ({ rootSessionId: id, isSystem: false, systemVisibility: null, visibility: "shared_write", viewerIsOwner: true,
        owner: { ...ALICE }, viewerShareAccess: null, identityOwner: null, viewerIsIdentityOwner: false });
    for (const [label, snapshot] of [
        ["old mode managed", (id) => ({ ...base(id), identityMode: "managed" })],
        ["no mode", (id) => base(id)],
        ["throwing mode", (id) => Object.defineProperty(base(id), "identityMode", { get() { throw new Error("x"); }, enumerable: true })],
        ["throwing read", () => { throw new Error("db down"); }],
    ]) {
        const { runtime, calls } = fixture({ snapshot });
        await assert.rejects(runtime.call("sendMessage", { sessionId: "s1", prompt: "hi" }, alice), undefined, label);
        assert.deepEqual(calls.filter(([name]) => name === "sendMessage"), [], `${label}: nothing sent`);
    }
    const { runtime, calls } = fixture();
    await runtime.call("sendMessage", { sessionId: "s1", prompt: "hi" }, alice);
    assert.equal(calls.filter(([name]) => name === "sendMessage").length, 1, "a default snapshot is served");
});
