/**
 * The portal follows each Run-as-me session's identity: canvas KV and the fact store of a Run-as-me session follow the
 * features its identity declares (registerIdentity policy.features canvasKv and facts; on by default, as for regular
 * sessions; off keeps the refusal codes they always had); canvas files and page actions stay off. The retired
 * PILOTSWARM_USER_SESSION_* settings stop the portal at start. Reachability does not change: another person, admins
 * included, gets NOT_FOUND.
 *
 * Run: node --test web/test/identity-user-session-settings.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { identityRegistryFor } from "../../../sdk/test/helpers/identity-registry.mjs";
import { sessionIdentityFeatures } from "pilotswarm-sdk";
import { PortalRuntime } from "../runtime.js";

const ALICE = { provider: "dev", subject: "alice" };
const BOB = { provider: "dev", subject: "bob" };
const as = (principal, role = "user") => ({ principal, authorization: { role } });
const alice = as(ALICE);
const bob = as(BOB);
const admin = as({ provider: "dev", subject: "carol" }, "admin");
const SESSIONS = {
    ida: { root: "ida", identity: ALICE, owner: ALICE },
    m1: { root: "m1", identity: null, owner: BOB },
};
const same = (a, b) => Boolean(a && b && a.provider === b.provider && a.subject === b.subject);
const identityOf = (id) => {
    const s = SESSIONS[id];
    if (!s) return null;
    // Each row names its identity and provider pin (user: the owner-token broker; default: ambient).
    return s.identity ? { mode: "user", ...s.identity, rootSessionId: s.root, identity: "user", binding: "owner-token-broker" }
        : { mode: "default", provider: null, subject: null, rootSessionId: s.root, identity: "default", binding: "ambient" };
};
const FACTS = [{ key: "fa", value: 1, sessionId: "ida", shared: false, scopeKey: "session:ida:fa", tags: [] }];

function withEnv(t, values) {
    const saved = {};
    for (const [k, v] of Object.entries(values)) {
        saved[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    t.after(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
}

/**
 * A portal runtime over a stand-in transport, with the Run-as-me "user" identity declaring `features` (policy.features;
 * none: nothing declared). The transport resolves a session's features as the SDK transport does.
 */
function fixture(t, features) {
    identityRegistryFor(t, true, features ? { userFeatures: features } : {});
    const calls = [];
    const hit = (name) => async (...a) => { calls.push(name); return name === "readFacts" ? { count: FACTS.length, facts: FACTS.map((f) => ({ ...f })) } : { ok: true }; };
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    const identities = async (ids) => new Map((ids || []).filter((id) => SESSIONS[id]).map((id) => [id, identityOf(id)]));
    runtime.transport = {
        getSessionAccess: async (id, viewer) => {
            const s = SESSIONS[id];
            if (!s) return null;
            return {
                rootSessionId: s.root, isSystem: false, systemVisibility: null, visibility: "private",
                viewerIsOwner: same(s.owner, viewer), owner: { ...s.owner }, viewerShareAccess: null,
                identityMode: s.identity ? "user" : "default", identityOwner: s.identity ? { ...s.identity } : null,
                viewerIsIdentityOwner: same(s.identity, viewer),
            };
        },
        getSessionIdentity: async (id) => identityOf(id),
        getSessionIdentities: identities,
        getSessionIdentityFeatures: async (id) => sessionIdentityFeatures(identityOf(id)),
        recordAuthzAudit: async () => {},
        readCanvasKv: hit("readCanvasKv"),
        writeCanvasKv: hit("writeCanvasKv"),
        canvasWorkspace: hit("canvasWorkspace"),
        sendMessage: hit("sendMessage"),
        readFacts: hit("readFacts"),
        storeFact: hit("storeFact"),
        deleteFactRecord: hit("deleteFact"),
        mgmt: { getSessionIdentity: async (id) => identityOf(id), getSessionIdentities: identities },
    };
    return { runtime, calls };
}
const coded = (code, status) => (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    if (status) assert.equal(err.status, status);
    return true;
};
const notFound = coded("NOT_FOUND", 404);
const KV_OPS = [
    ["readCanvasKv", { sessionId: "ida", slot: 1 }],
    ["writeCanvasKv", { sessionId: "ida", slot: 1, ops: [{ op: "put", key: "app/x", value: 1 }] }],
];
const FILE_AND_ACTION_OPS = [
    ["canvasWorkspace", { sessionId: "ida", slot: 1, call: { op: "list" } }],
    ["sendMessage", { sessionId: "ida", prompt: "[canvas-action] {\"action\":\"go\"}" }],
];
const FACT_OPS = [
    ["readFacts", { sessionId: "ida" }],
    ["storeFact", { input: { key: "k", value: 1, sessionId: "ida" } }],
    ["deleteFact", { input: { key: "k", sessionId: "ida" } }],
];

test("PS-01 the portal refuses every retired PILOTSWARM_USER_SESSION_* setting at start, by name, with or without Run-as-me", (t) => {
    identityRegistryFor(t, true);
    withEnv(t, { PILOTSWARM_USER_SESSION_CANVAS_KV: undefined, PILOTSWARM_USER_SESSION_CANVAS_APPS: undefined,
        PILOTSWARM_USER_SESSION_FACTS: undefined });
    const plain = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    assert.equal(plain.userSessions, undefined, "no process-wide Run-as-me settings");
    for (const runAsMe of [true, false]) {
        identityRegistryFor(t, runAsMe);
        for (const [name, value] of [["PILOTSWARM_USER_SESSION_CANVAS_KV", "false"], ["PILOTSWARM_USER_SESSION_CANVAS_APPS", ""],
            ["PILOTSWARM_USER_SESSION_FACTS", "value-not-printed"]]) {
            process.env[name] = value;
            assert.throws(() => new PortalRuntime({ store: "sqlite::memory:", mode: "local" }), (e) => e.code === "USER_SESSION_SETTINGS_RETIRED"
                && e.message.includes(name) && !e.message.includes("value-not-printed"), `${name} (Run-as-me ${runAsMe})`);
            delete process.env[name];
        }
    }
});

test("PS-02 bootstrap userSessions names the identities whose canvas pages run scripts (an explicit canvasScripts: true)", async (t) => {
    const { runtime } = fixture(t);
    assert.deepEqual((await runtime.getBootstrap()).userSessions, { canvasScriptIdentities: [] }, "nothing declared: no scripts");
    const on = fixture(t, { canvasScripts: true, canvasKv: false, facts: "off" });
    assert.deepEqual((await on.runtime.getBootstrap()).userSessions, { canvasScriptIdentities: ["user"] });
});

test("PS-03 canvas KV off: the owner gets IDENTITY_TOOL_NOT_SUPPORTED, others NOT_FOUND; nothing reaches the transport", async (t) => {
    const { runtime, calls } = fixture(t, { canvasKv: false });
    for (const [method, params] of [...KV_OPS, ...FILE_AND_ACTION_OPS]) {
        await assert.rejects(runtime.call(method, params, alice), (err) => coded("IDENTITY_TOOL_NOT_SUPPORTED", 403)(err)
            && /canvas KV, canvas files and page actions are off/.test(err.message), `alice ${method}`);
        await assert.rejects(runtime.call(method, params, bob), notFound, `bob ${method}`);
    }
    assert.deepEqual(calls, []);
});

test("PS-04 canvas KV on (the default): the owner reads and writes the KV; canvas files and page actions stay off; others still NOT_FOUND", async (t) => {
    const { runtime, calls } = fixture(t);
    for (const [method, params] of KV_OPS) {
        await runtime.call(method, params, alice);
        await assert.rejects(runtime.call(method, params, bob), notFound, `bob ${method}`);
        await assert.rejects(runtime.call(method, params, admin), notFound, `admin ${method}`);
    }
    assert.deepEqual(calls, ["readCanvasKv", "writeCanvasKv"]);
    for (const [method, params] of FILE_AND_ACTION_OPS) {
        await assert.rejects(runtime.call(method, params, alice), (err) => coded("IDENTITY_TOOL_NOT_SUPPORTED", 403)(err)
            && /canvas files and page actions are off/.test(err.message) && !/canvas KV/.test(err.message), `alice ${method}`);
    }
    assert.deepEqual(calls, ["readCanvasKv", "writeCanvasKv"], "files and page actions reached nothing");
});

test("PS-05 facts off: the owner gets IDENTITY_FACTS_DISABLED, others NOT_FOUND; facts on (the default): the owner reaches the fact store", async (t) => {
    const off = fixture(t, { canvasKv: true, canvasApps: true, facts: "off" });
    for (const [method, params] of FACT_OPS) {
        await assert.rejects(off.runtime.call(method, params, alice), coded("IDENTITY_FACTS_DISABLED", 403), `alice ${method}`);
        await assert.rejects(off.runtime.call(method, params, bob), notFound, `bob ${method}`);
    }
    assert.deepEqual(off.calls, []);
    const on = fixture(t);
    for (const [method, params] of FACT_OPS) {
        await on.runtime.call(method, params, alice);
        await assert.rejects(on.runtime.call(method, params, bob), notFound, `bob ${method}`);
        await assert.rejects(on.runtime.call(method, params, admin), notFound, `admin ${method}`);
    }
    assert.deepEqual(on.calls, ["readFacts", "storeFact", "deleteFact"]);
});

test("PS-06 an identity that does not resolve gets nothing: facts and canvas KV refuse for its owner", async (t) => {
    const { runtime, calls } = fixture(t);
    runtime.transport.getSessionIdentityFeatures = async (id) => sessionIdentityFeatures({ ...identityOf(id), binding: "legacy:owner-token-broker" });
    await assert.rejects(runtime.call("readFacts", { sessionId: "ida" }, alice), coded("IDENTITY_FACTS_DISABLED", 403));
    await assert.rejects(runtime.call("readCanvasKv", { sessionId: "ida", slot: 1 }, alice), coded("IDENTITY_TOOL_NOT_SUPPORTED", 403));
    delete runtime.transport.getSessionIdentityFeatures;
    await assert.rejects(runtime.call("readFacts", { sessionId: "ida" }, alice), coded("IDENTITY_FACTS_DISABLED", 403), "a transport that cannot tell");
    assert.deepEqual(calls, []);
});
