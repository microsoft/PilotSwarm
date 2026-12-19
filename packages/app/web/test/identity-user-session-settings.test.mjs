/**
 * The portal reads PILOTSWARM_USER_SESSION_CANVAS_KV, _CANVAS_APPS and _FACTS for Run-as-me sessions: canvas KV and the
 * fact store of a Run-as-me session follow the settings (on by default, as for regular sessions; off keeps the refusal
 * codes they always had); canvas files and page actions stay off. Reachability does not change: another person, admins included, gets NOT_FOUND.
 *
 * Run: node --test web/test/identity-user-session-settings.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { identityRegistryFor } from "../../../sdk/test/helpers/identity-registry.mjs";
import { parseUserSessionSettings } from "pilotswarm-sdk";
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
    return s.identity ? { mode: "user", ...s.identity, rootSessionId: s.root } : { mode: "default", provider: null, subject: null, rootSessionId: s.root };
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

/** A portal runtime over a stand-in transport. `settings`: the PILOTSWARM_USER_SESSION_* values it runs with. */
function fixture(settings = {}) {
    const calls = [];
    const hit = (name) => async (...a) => { calls.push(name); return name === "readFacts" ? { count: FACTS.length, facts: FACTS.map((f) => ({ ...f })) } : { ok: true }; };
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.userSessions = parseUserSessionSettings(settings);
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

test("PS-01 the portal parses the three settings at start: defaults on, values from env, a bad value stops it", (t) => {
    identityRegistryFor(t, true);
    withEnv(t, { PILOTSWARM_USER_SESSION_CANVAS_KV: undefined, PILOTSWARM_USER_SESSION_CANVAS_APPS: undefined,
        PILOTSWARM_USER_SESSION_FACTS: undefined });
    const plain = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    assert.deepEqual([plain.userSessions.canvasKv, plain.userSessions.canvasApps, plain.userSessions.facts], [true, true, "on"]);
    process.env.PILOTSWARM_USER_SESSION_CANVAS_KV = "false";
    process.env.PILOTSWARM_USER_SESSION_CANVAS_APPS = "false";
    process.env.PILOTSWARM_USER_SESSION_FACTS = "off";
    const off = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    assert.deepEqual([off.userSessions.canvasKv, off.userSessions.canvasApps, off.userSessions.facts], [false, false, "off"]);
    process.env.PILOTSWARM_USER_SESSION_FACTS = "true";
    assert.throws(() => new PortalRuntime({ store: "sqlite::memory:", mode: "local" }), /USER_SESSION_SETTINGS_INVALID/);
    // A registry without Run-as-me: the settings are not read (as for the other five); the defaults apply.
    process.env.PILOTSWARM_USER_SESSION_FACTS = "off";
    identityRegistryFor(t, false);
    const unread = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    assert.deepEqual([unread.userSessions.canvasKv, unread.userSessions.canvasApps, unread.userSessions.facts], [true, true, "on"]);
});

test("PS-02 bootstrap userSessions carries the three settings next to canvasScripts", async (t) => {
    identityRegistryFor(t, true);
    const { runtime } = fixture();
    assert.deepEqual((await runtime.getBootstrap()).userSessions, { canvasScripts: true, canvasKv: true, canvasApps: true, facts: "on" });
    runtime.userSessions = parseUserSessionSettings({ PILOTSWARM_USER_SESSION_CANVAS_KV: "false", PILOTSWARM_USER_SESSION_CANVAS_APPS: "false",
        PILOTSWARM_USER_SESSION_FACTS: "off", PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS: "false" });
    assert.deepEqual((await runtime.getBootstrap()).userSessions, { canvasScripts: false, canvasKv: false, canvasApps: false, facts: "off" });
});

test("PS-03 canvas KV off: the owner gets IDENTITY_TOOL_NOT_SUPPORTED, others NOT_FOUND; nothing reaches the transport", async () => {
    const { runtime, calls } = fixture({ PILOTSWARM_USER_SESSION_CANVAS_KV: "false" });
    for (const [method, params] of [...KV_OPS, ...FILE_AND_ACTION_OPS]) {
        await assert.rejects(runtime.call(method, params, alice), (err) => coded("IDENTITY_TOOL_NOT_SUPPORTED", 403)(err)
            && /canvas KV, canvas files and page actions are off/.test(err.message), `alice ${method}`);
        await assert.rejects(runtime.call(method, params, bob), notFound, `bob ${method}`);
    }
    assert.deepEqual(calls, []);
});

test("PS-04 canvas KV on (the default): the owner reads and writes the KV; canvas files and page actions stay off; others still NOT_FOUND", async () => {
    const { runtime, calls } = fixture();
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

test("PS-05 facts off: the owner gets IDENTITY_FACTS_DISABLED, others NOT_FOUND; facts on (the default): the owner reaches the fact store", async () => {
    const off = fixture({ PILOTSWARM_USER_SESSION_CANVAS_KV: "true", PILOTSWARM_USER_SESSION_CANVAS_APPS: "true", PILOTSWARM_USER_SESSION_FACTS: "off" });
    for (const [method, params] of FACT_OPS) {
        await assert.rejects(off.runtime.call(method, params, alice), coded("IDENTITY_FACTS_DISABLED", 403), `alice ${method}`);
        await assert.rejects(off.runtime.call(method, params, bob), notFound, `bob ${method}`);
    }
    assert.deepEqual(off.calls, []);
    const on = fixture();
    for (const [method, params] of FACT_OPS) {
        await on.runtime.call(method, params, alice);
        await assert.rejects(on.runtime.call(method, params, bob), notFound, `bob ${method}`);
        await assert.rejects(on.runtime.call(method, params, admin), notFound, `admin ${method}`);
    }
    assert.deepEqual(on.calls, ["readFacts", "storeFact", "deleteFact"]);
});
