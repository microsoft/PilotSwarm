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
import { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry, IdentitySessionError } from "pilotswarm-sdk";
import { resetIdentityRegistryForTests } from "../../../sdk/dist/identity-registry.js";
import { identityPlatformRefusal } from "../../../sdk/dist/identity-base.js";
import { normalizeEntraPrincipal } from "../auth/normalize/entra.js";
import { RESTRICTED_CLIENT_IDS_SETTING, stampClientRestriction } from "../auth/client-restriction.js";
import { createJsonRpcError } from "../server.js";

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

test("T8 the Workflow route's legacy selector refusal is a fixed identity refusal (IdentitySessionError), with the fixed body", async () => {
    deploy({ ownerBoundDefault: false });
    const { runtime, writes } = fixture();
    const got = await publicRefusal(runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityMode: "user" }, person()));
    assert.equal(got?.status, 400);
    assert.equal(got?.body?.code, "IDENTITY_SELECTOR_INVALID");
    assert.equal(got?.body?.error, "The identity selector is not valid.", "the registry's fixed text, not the error's own");
    assert.deepEqual(writes, []);
});
