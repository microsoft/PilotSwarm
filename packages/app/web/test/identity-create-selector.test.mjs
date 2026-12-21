/**
 * START-ID (item 6), T8: the refusal order on the Web API's create routes (plan rev 3a, "Refusal order").
 *
 * An unsupported connection (a restricted client, or a token with no signed-in person) gets ONE connection refusal for
 * every create that does not succeed: 403 IDENTITY_USER_AUTHENTICATION_REQUIRED, "This connection cannot create a
 * session on your behalf." — the same body for an owner-bound name, an unknown name, a forbidden name, an omitted
 * owner-bound default and the feature on or off, so no name class or flag state is visible to it. A permitted non-user
 * create still succeeds there. A supported connection (a signed-in person) gets ONE generic selection refusal for every
 * unavailable or denied name, with the feature on or off: 403 IDENTITY_NOT_BINDABLE. Nothing reaches the writer on a
 * refusal.
 *
 * Run: node --test test/identity-create-selector.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry, IdentitySessionError, RUN_AS_ME_SNAPSHOT_SCHEMA } from "pilotswarm-sdk";
import { resetIdentityRegistryForTests } from "../../../sdk/dist/identity-registry.js";
import { identityPlatformRefusal } from "../../../sdk/dist/identity-base.js";
import { normalizeEntraPrincipal } from "../auth/normalize/entra.js";
import { RESTRICTED_CLIENT_IDS_SETTING, stampClientRestriction } from "../auth/client-restriction.js";
import { createJsonRpcError } from "../server.js";
import { PilotSwarmManagementClient } from "pilotswarm-sdk";
import { NodeSdkTransport } from "../../host/src/node-sdk-transport.js";

const PORTAL_CLIENT = "11111111-1111-1111-1111-111111111111";
const MCP_CLIENT = "22222222-2222-2222-2222-222222222222";
const SERVICE_CLIENT = "44444444-4444-4444-4444-444444444444";
const ENV = { [RESTRICTED_CLIENT_IDS_SETTING]: MCP_CLIENT };
const MI = "PILOTSWARM_USE_MANAGED_IDENTITY";

/** A deployment: as-me owner-bound and private; work ambient; forbidden never bindable. `ownerBoundDefault` picks the default. */
function deploy({ ownerBoundDefault }) {
    resetIdentityRegistryForTests();
    registerIdentity({
        id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), default: ownerBoundDefault,
        policy: { ownerBound: true, sharing: "private", canBind: (p) => identityPlatformRefusal(process.env) === null && Boolean(p?.subject) },
    });
    registerIdentity({ id: "work", label: "Work", provider: ambientProvider(), default: !ownerBoundDefault, policy: { sharing: "allowed" } });
    registerIdentity({ id: "forbidden", label: "Forbidden", provider: ambientProvider(), policy: { canBind: () => false } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
}
deploy({ ownerBoundDefault: false });
const { PortalRuntime } = await import("../runtime.js");

function caller(claims) {
    const principal = stampClientRestriction(normalizeEntraPrincipal({ oid: "alice-oid", tid: "tenant", ...claims }), claims, ENV);
    return { principal, authorization: { allowed: true, role: "user" } };
}
const person = () => caller({ azp: PORTAL_CLIENT, scp: "access_as_user" });
const UNSUPPORTED = {
    "restricted client": () => caller({ azp: MCP_CLIENT, scp: "access_as_user" }),
    "app-only service token": () => caller({ azp: SERVICE_CLIENT, roles: ["user"] }),
    "service token marked app": () => caller({ azp: SERVICE_CLIENT, roles: ["user"], idtyp: "app" }),
};

function fixture() {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime._recordAudit = () => {};
    runtime._runAsMeWorkerFence = async () => ({ ok: true });
    runtime._readRunAsMeEligibility = async () => null;
    const writes = [];
    runtime.transport.createSession = async (opts) => { writes.push(["createSession", opts]); return { sessionId: "s1" }; };
    runtime.transport.createSessionForAgent = async (name, opts) => { writes.push(["createSessionForAgent", name, opts]); return { sessionId: "s2" }; };
    runtime.transport.createSessionForWorkflow = async (ref, opts) => { writes.push(["createSessionForWorkflow", ref, opts]); return { sessionId: "s3" }; };
    return { runtime, writes };
}

/** The complete public refusal, as /api/rpc sends it (status and body). */
async function publicRefusal(promise) {
    try { await promise; } catch (error) { return createJsonRpcError(error, 500); }
    return null;
}

const SERVICE_ONLY = {
    status: 403,
    body: {
        ok: false, code: "IDENTITY_USER_AUTHENTICATION_REQUIRED", error: "This connection cannot create a session on your behalf.",
        fix: "Use personal Web API mode with your own Entra login, without a static token or shared HTTP connection.",
    },
};
const NOT_BINDABLE = { status: 403, body: { ok: false, code: "IDENTITY_NOT_BINDABLE", error: "This identity is not available for binding." } };

/** Runs `promise()` with the platform's identity-session switch off (managed-identity database auth) or on. */
async function withFlag(off, promise) {
    const before = process.env[MI];
    if (off) process.env[MI] = "true"; else delete process.env[MI];
    try { return await promise(); } finally { if (before === undefined) delete process.env[MI]; else process.env[MI] = before; }
}

const DENIED_REQUESTS = [
    ["owner-bound name", "createSession", { identityId: "as-me" }],
    ["unknown name", "createSession", { identityId: "never-registered" }],
    ["forbidden name", "createSession", { identityId: "forbidden" }],
    ["named agent, owner-bound name", "createSessionForAgent", { agentName: "reader", identityId: "as-me" }],
    ["named agent, unknown name", "createSessionForAgent", { agentName: "reader", identityId: "never-registered" }],
    ["Workflow, owner-bound name", "createSessionForWorkflow", { ref: "pkg/wf", identityId: "as-me" }],
    ["Workflow, unknown name", "createSessionForWorkflow", { ref: "pkg/wf", identityId: "never-registered" }],
];

test("T8 an unsupported connection gets one connection refusal, byte-identical across names, the omitted owner-bound default and both flag states; nothing is written", async () => {
    for (const ownerBoundDefault of [false, true]) {
        deploy({ ownerBoundDefault });
        const requests = [...DENIED_REQUESTS, ...(ownerBoundDefault ? [
            ["omitted owner-bound default", "createSession", {}],
            ["named agent, omitted owner-bound default", "createSessionForAgent", { agentName: "reader" }],
            ["Workflow, omitted owner-bound default", "createSessionForWorkflow", { ref: "pkg/wf" }],
        ] : [])];
        for (const off of [false, true]) {
            for (const [who, make] of Object.entries(UNSUPPORTED)) {
                const { runtime, writes } = fixture();
                for (const [label, method, params] of requests) {
                    assert.deepEqual(await withFlag(off, () => publicRefusal(runtime.call(method, params, make()))), SERVICE_ONLY,
                        `${who}, ${label}, default ${ownerBoundDefault ? "as-me" : "work"}, flag ${off ? "off" : "on"}`);
                }
                assert.deepEqual(writes, [], `${who}: no refused create reached the writer`);
            }
        }
    }
    deploy({ ownerBoundDefault: false });
});

test("T8 a permitted non-user create still succeeds on an unsupported connection: an allowed name, and omission with a non-owner-bound default", async () => {
    deploy({ ownerBoundDefault: false });
    for (const off of [false, true]) {
        for (const [who, make] of Object.entries(UNSUPPORTED)) {
            const { runtime, writes } = fixture();
            await withFlag(off, async () => {
                await runtime.call("createSession", { identityId: "work" }, make());
                await runtime.call("createSession", {}, make());
                await runtime.call("createSessionForAgent", { agentName: "reader", identityId: "work" }, make());
            });
            assert.equal(writes.length, 3, `${who} flag ${off ? "off" : "on"}`);
        }
    }
});

test("T8 a supported connection gets one generic selection refusal for unavailable or denied names, with the flag on or off; the writer's feature-off refusal reads the same", async () => {
    deploy({ ownerBoundDefault: false });
    for (const off of [false, true]) {
        const { runtime, writes } = fixture();
        await withFlag(off, async () => {
            for (const [label, method, params] of [
                ["unknown name", "createSession", { identityId: "never-registered" }],
                ["forbidden name", "createSession", { identityId: "forbidden" }],
                ["named agent, unknown name", "createSessionForAgent", { agentName: "reader", identityId: "never-registered" }],
                ["Workflow, unknown name", "createSessionForWorkflow", { ref: "pkg/wf", identityId: "never-registered" }],
                ...(off ? [["owner-bound name with the feature off", "createSession", { identityId: "as-me" }]] : []),
            ]) {
                assert.deepEqual(await publicRefusal(runtime.call(method, params, person())), NOT_BINDABLE, `${label}, flag ${off ? "off" : "on"}`);
            }
            assert.deepEqual(writes, []);
        });
    }
    // The writer refuses an owner-bound root when the platform turns identity sessions off (client.ts): the same body.
    const { runtime } = fixture();
    runtime.transport.createSession = async () => {
        throw new IdentitySessionError("Create refused: identity sessions are disabled: managed identity.", "IDENTITY_SESSIONS_DISABLED", 403);
    };
    assert.deepEqual(await publicRefusal(runtime.call("createSession", { identityId: "as-me" }, person())), NOT_BINDABLE);
});

test("T8 missing authentication is refused before any name is read, the same for every name (the Web API's own 401)", async () => {
    deploy({ ownerBoundDefault: true });
    const { runtime, writes } = fixture();
    runtime.authz = { ...runtime.authz, enforce: true };
    const none = { principal: null, authorization: { allowed: false, role: "anonymous" } };
    const bodies = new Set();
    for (const [, method, params] of [...DENIED_REQUESTS, ["omitted", "createSession", {}]]) {
        bodies.add(JSON.stringify(await publicRefusal(runtime.call(method, params, none))));
    }
    // Every request gets the same answer; the router's requireAuth answers 401 before runtime.call is reached at all.
    assert.equal(bodies.size, 1, [...bodies].join("\n"));
    assert.deepEqual(writes, []);
    deploy({ ownerBoundDefault: false });
});

test("T8 the Workflow route's legacy selector refusal is the fixed retired refusal (IdentitySessionError), with the fixed body", async () => {
    deploy({ ownerBoundDefault: false });
    const { runtime, writes } = fixture();
    const got = await publicRefusal(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityMode: "user" }, person()));
    assert.equal(got?.status, 400);
    assert.equal(got?.body?.code, "IDENTITY_SELECTOR_INVALID");
    assert.equal(got?.body?.error, "identityMode is not supported.", "the retired selector's fixed text, not the error's own");
    assert.deepEqual(writes, []);
});

// ─── The paired create operations (architect ruling 20:20Z) ─────────────────────────────────────────────────────

import http from "node:http";
import express from "express";
import { createApiRouter } from "../api/router.js";
import { installJsonBodyLimits } from "../server.js";

const ORDINARY_OP = { status: 400, body: { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "The identity selector is not accepted on this operation.", fix: "Use the named create operation with identity." } };
const MALFORMED = { status: 400, body: { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "Invalid identity selector.", fix: "Supply a nonempty logical name in identity." } };
const MIXED = { status: 400, body: { ok: false, code: "IDENTITY_SELECTOR_CONFLICT", error: "Multiple identity selectors were supplied.", fix: "Send identity alone." } };
const RETIRED = { status: 400, body: { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "identityMode is not supported.", fix: "Send identity instead." } };
const OVERRIDE = { status: 400, body: { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "The caller cannot set the session owner or credentials.", fix: "Send only the logical identity and ordinary create options." } };
const UNAVAILABLE = { status: 503, body: { ok: false, code: "IDENTITY_BIND_CHECK_UNAVAILABLE", error: "Identity selection is temporarily unavailable." } };

const PAIRS = [
    ["createSession", "createSessionWithIdentity", {}],
    ["createSessionForAgent", "createSessionForAgentWithIdentity", { agentName: "reader" }],
    ["createSessionForWorkflow", "createSessionForWorkflowWithIdentity", { ref: "pkg/wf" }],
];

/** A fixture whose transport echoes the identity it was asked for (or the default for omission), like the writer. */
function echoingFixture({ echo } = {}) {
    const made = fixture();
    const bound = (opts) => ({ identityId: echo !== undefined ? echo : (opts.identityId ?? "work") });
    made.runtime.transport.createSession = async (opts) => { made.writes.push(["createSession", opts]); return { sessionId: "s1", ...bound(opts) }; };
    made.runtime.transport.createSessionForAgent = async (name, opts) => { made.writes.push(["createSessionForAgent", name, opts]); return { sessionId: "s2", ...bound(opts) }; };
    // SEC-1: the Workflow route is the real host transport and the real management client; only the store below them is a
    // fake, and it records the row exactly as asked (or `echo` when a test makes it bind something else). Nothing here
    // supplies the result's identityId: it is whatever the management client returns.
    workflowChain(made, { stored: (opts) => (echo !== undefined ? echo : (opts.identityId ?? "work")) });
    return made;
}

/**
 * The real Workflow create chain under a PortalRuntime: NodeSdkTransport.createSessionForWorkflow (host) →
 * PilotSwarmManagementClient.createSessionForWorkflow (SDK) → a session writer and a catalog. `stored(opts)` is the
 * identity the store binds; `made.kickoffs` counts the kickoff sends and `made.attaches` the definition attaches.
 */
function workflowChain(made, { stored }) {
    made.kickoffs = [];
    made.attaches = [];
    const rows = new Map();
    let next = 0;
    const mgmt = {
        _ensureStarted() {},
        _definitionFailure: (error) => error,
        _catalog: { getSessionIdentity: async (id) => (rows.has(id) ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: rows.get(id) } : null) },
        prepareSessionForWorkflow: async () => ({ ref: "pkg/wf", packageId: "pkg-1", sha256: "a".repeat(64), title: "wf · pkg", systemMessage: "s", kickoff: "Greet them." }),
        attachSessionWorkflowPackage: async (sessionId) => { made.attaches.push(sessionId); return { revision: 1, created: true }; },
        deleteSession: async (sessionId) => { made.writes.push(["deleteSession", sessionId]); },
        // The management view: no identityId of its own, so the result's identityId can only be the verified stored one.
        getSession: async () => ({ model: "test:model" }),
    };
    mgmt.createSessionForWorkflow = PilotSwarmManagementClient.prototype.createSessionForWorkflow.bind(mgmt);
    const host = Object.assign(Object.create(NodeSdkTransport.prototype), {
        currentUser: null,
        sessionHandles: new Map(),
        mgmt,
        client: {
            createSession: async (config) => {
                const sessionId = `wf-${++next}`;
                // Recorded as the writer sees it: the one name the management client passes on (as identity), or none.
                made.writes.push(["createSessionForWorkflow", config.identity ?? config.identityId, { ...config, identityId: config.identity ?? config.identityId }]);
                rows.set(sessionId, stored(config.identity !== undefined ? { identityId: config.identity } : config));
                return { sessionId, send: async (text) => { made.kickoffs.push([sessionId, text]); } };
            },
        },
    });
    made.runtime.transport.createSessionForWorkflow = (ref, opts) => host.createSessionForWorkflow(ref, opts);
    return made;
}

test("T14 identity on an ordinary create operation is refused by presence before any write — null and an explicit undefined included", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [ordinary, , base] of PAIRS) {
        const { runtime, writes } = echoingFixture();
        for (const value of ["work", "default", "as-me", null, undefined, ""]) {
            assert.deepEqual(await publicRefusal(runtime.call(ordinary, { ...base, identity: value }, person())), ORDINARY_OP, `${ordinary} ${JSON.stringify(value)}`);
        }
        assert.deepEqual(writes, [], `${ordinary}: nothing written`);
        // Omission and the deprecated identityId still work there.
        await runtime.call(ordinary, { ...base }, person());
        await runtime.call(ordinary, { ...base, identityId: "work" }, person());
        assert.equal(writes.length, 2);
        assert.equal(writes[0].at(-1).identityId, undefined, "omission sends no selector to the writer");
    }
});

test("T15 a named create operation with identity missing, null, undefined, empty or malformed, or mixed with identityId, is refused before any write", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [, named, base] of PAIRS) {
        const { runtime, writes } = echoingFixture();
        for (const params of [{}, { identity: null }, { identity: undefined }, { identity: "" }, { identity: "As-Me" }, { identityId: "work" }]) {
            assert.deepEqual(await publicRefusal(runtime.call(named, { ...base, ...params }, person())), MALFORMED, `${named} ${JSON.stringify(params)}`);
        }
        assert.deepEqual(await publicRefusal(runtime.call(named, { ...base, identity: "work", identityId: "work" }, person())), MIXED);
        assert.deepEqual(await publicRefusal(runtime.call(named, { ...base, identity: "work", identityMode: "default" }, person())), RETIRED);
        assert.deepEqual(writes, [], `${named}: nothing written`);
    }
});

test("named create binds exactly the requested name; an explicit 'default' is the literal registration, omission the configured default (T10)", async () => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private", canBind: (p) => Boolean(p?.subject) } });
    registerIdentity({ id: "work", label: "Work", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "default", label: "Literal default", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    for (const [ordinary, named, base] of PAIRS) {
        const { runtime, writes } = echoingFixture();
        // The agent route also requires the workers' published Run-as-me eligibility for the agent's copy.
        runtime._runAsMeCopyKey = async (agentName) => agentName;
        runtime._readRunAsMeEligibility = async () => ({ schema: RUN_AS_ME_SNAPSHOT_SCHEMA, agents: { reader: { eligible: true, unsupported: [] } } });
        const literal = await runtime.call(named, { ...base, identity: "default" }, person());
        assert.equal(writes.at(-1).at(-1).identityId, "default", `${named}: the literal name reaches the writer`);
        assert.equal(literal.identityId, "default");
        const omitted = await runtime.call(ordinary, { ...base }, person());
        assert.equal(writes.at(-1).at(-1).identityId, undefined, `${ordinary}: omission sends no selector`);
        assert.equal(omitted.identityId, "work", "the configured default");
        const asMe = await runtime.call(named, { ...base, identity: "as-me" }, person());
        assert.equal(writes.at(-1).at(-1).identityId, "as-me");
        assert.equal(asMe.identityId, "as-me");
    }
    deploy({ ownerBoundDefault: false });
});

test("named create: a bound identity that differs from the requested name is the fixed 503 (a defect seam), never another identity's reference", async () => {
    deploy({ ownerBoundDefault: false });
    for (const [, named, base] of PAIRS) {
        for (const echo of ["default", null]) {
            const { runtime } = echoingFixture({ echo });
            assert.deepEqual(await publicRefusal(runtime.call(named, { ...base, identity: "work" }, person())), UNAVAILABLE, `${named} echo ${echo}`);
        }
    }
});

test("SEC-1 named Workflow create through the real host and management result: the exact stored identity, one session, one kickoff; a wrong stored binding starts nothing", async () => {
    deploy({ ownerBoundDefault: false });
    const made = workflowChain(fixture(), { stored: (opts) => opts.identityId ?? "work" });
    const view = await made.runtime.call("createSessionForWorkflowWithIdentity", { ref: "pkg/wf", identity: "work" }, person());
    assert.equal(view.identityId, "work", "the result carries the verified stored identity");
    assert.equal(made.writes.filter(([op]) => op === "createSessionForWorkflow").length, 1, "one session");
    assert.deepEqual(made.attaches, [view.sessionId], "one attach");
    assert.deepEqual(made.kickoffs.map(([id]) => id), [view.sessionId], "one kickoff");
    // The store binds another identity: refused before attach and kickoff; no retry, no delete.
    const wrong = workflowChain(fixture(), { stored: () => "as-me" });
    assert.deepEqual(await publicRefusal(wrong.runtime.call("createSessionForWorkflowWithIdentity", { ref: "pkg/wf", identity: "work" }, person())), UNAVAILABLE);
    assert.equal(wrong.writes.filter(([op]) => op === "createSessionForWorkflow").length, 1, "one session, no retry");
    assert.deepEqual(wrong.attaches, [], "no attach");
    assert.deepEqual(wrong.kickoffs, [], "no kickoff");
    assert.equal(wrong.writes.filter(([op]) => op === "deleteSession").length, 0, "no delete");
});

test("SEC-1 the Workflow create result's identityId is the stored binding for omission too (the configured default)", async () => {
    deploy({ ownerBoundDefault: false });
    const made = workflowChain(fixture(), { stored: (opts) => opts.identityId ?? "work" });
    const view = await made.runtime.call("createSessionForWorkflow", { ref: "pkg/wf" }, person());
    assert.equal(view.identityId, "work");
    assert.equal(made.kickoffs.length, 1);
});

/** The real /api/v1 router and JSON body parsing in front of a real runtime; every request a raw HTTP body. */
async function routerHarness(runtime, who) {
    const app = express();
    installJsonBodyLimits(app);
    app.use("/api/v1", createApiRouter({ runtime, requireAuth: (req, _res, next) => { req.auth = who(); next(); } }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const post = async (path, text) => {
        const res = await fetch(`${url}/api/v1${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: text });
        return { status: res.status, body: await res.json() };
    };
    return { post, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("T9 raw REST bodies: duplicates refuse before JSON.parse's last copy is used; overrides refuse before the router's allowlist strips them; T14/T15 over HTTP", async (t) => {
    deploy({ ownerBoundDefault: false });
    const { runtime, writes } = echoingFixture();
    const { post, close } = await routerHarness(runtime, person);
    t.after(close);
    for (const [path, text, expected] of [
        ["/sessions/with-identity", '{"identity":"work","identity":"work"}', MIXED],
        ["/sessions/with-identity", '{"identity":"as-me","identity":"work"}', MIXED],
        ["/sessions", '{"identityId":"work","identityId":"work"}', MIXED],
        ["/sessions", '{"identity":"work"}', ORDINARY_OP],
        ["/sessions", '{"identity":null}', ORDINARY_OP],
        ["/sessions/for-agent", '{"agentName":"reader","identity":"work"}', ORDINARY_OP],
        ["/sessions/for-workflow", '{"ref":"pkg/wf","identity":"work"}', ORDINARY_OP],
        ["/sessions", '{"identityMode":"user"}', RETIRED],
        ["/sessions", '{"owner":{"provider":"p","subject":"s"}}', OVERRIDE],
        ["/sessions/with-identity", '{"identity":"work","identityBindContext":{"surface":"portal"}}', OVERRIDE],
        ["/sessions/with-identity", '{"identity":"work","personSignedIn":true,"principal":null}', OVERRIDE],
        ["/sessions/with-identity", "{}", MALFORMED],
        ["/sessions/with-identity", '{"identity":null}', MALFORMED],
        ["/sessions/for-agent/with-identity", '{"agentName":"reader"}', MALFORMED],
        ["/sessions/for-workflow/with-identity", '{"ref":"pkg/wf","identity":"work","identityId":"work"}', MIXED],
        ["/sessions/with-identity", '{"identityName":"work","identity":"work"}', MALFORMED],
    ]) {
        assert.deepEqual(await post(path, text), expected, `${path} ${text}`);
    }
    assert.deepEqual(writes, [], "nothing written");
    const ok = await post("/sessions/with-identity", '{"identity":"work"}');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.result.identityId, "work");
    assert.equal(writes.length, 1);
});

test("T9 the /api/rpc body's params are read raw too: a repeated selector in params is a conflict", async () => {
    const { readRpcCreateInput } = await import("../identity-create-input.js");
    const text = '{"method":"createSessionWithIdentity","params":{"identity":"work","identity":"work"}}';
    assert.throws(() => readRpcCreateInput("createSessionWithIdentity", JSON.parse(text).params, text), (e) => e.code === "IDENTITY_SELECTOR_CONFLICT");
    assert.deepEqual(readRpcCreateInput("createSessionWithIdentity", { identity: "work" }, '{"method":"createSessionWithIdentity","params":{"identity":"work"}}'), { identityId: "work" });
    assert.equal(readRpcCreateInput("listSessions", { identity: "x" }, "{}"), null, "not a create operation");
});
