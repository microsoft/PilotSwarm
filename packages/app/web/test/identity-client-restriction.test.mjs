/**
 * Finding 4 (option A): the portal service cannot tell the portal from another bearer client (an MCP server, a CLI) by
 * the user alone, so the verified token's client decides. A client listed in PORTAL_AUTH_RESTRICTED_CLIENT_IDS, or a
 * token without a verified azp/appid, never sees, binds or creates an owner-bound identity. Discovery omits them without
 * a trace; bind and create give the unknown-identity 403, also when an omitted selector resolves to an owner-bound
 * default, and nothing reaches the writer.
 *
 * Run: node --test test/identity-client-restriction.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy } from "pilotswarm-sdk";
import { normalizeEntraPrincipal } from "../auth/normalize/entra.js";
import { assertClientRestrictionConfigured, isRestrictedClient, personSignedIn, RESTRICTED_CLIENT_IDS_SETTING, stampClientRestriction, stampTrustedInteractiveClient } from "../auth/client-restriction.js";
import { withIdentityRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";

const PORTAL_CLIENT = "11111111-1111-1111-1111-111111111111";
const MCP_CLIENT = "22222222-2222-2222-2222-222222222222";
const ENV = { [RESTRICTED_CLIENT_IDS_SETTING]: `${MCP_CLIENT}, 33333333-3333-3333-3333-333333333333` };

// One deployment for this process: the owner-bound identity is the default, so an omitted selector resolves to it.
function registerDeployment() {
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), default: true, policy: { ownerBound: true, sharing: "private" } });
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
}
registerDeployment();
const { PortalRuntime } = await import("../runtime.js");

/** An auth context built the way the Entra provider builds it after the token verified. */
function caller(claims) {
    const principal = stampClientRestriction(normalizeEntraPrincipal({ oid: "alice-oid", tid: "tenant", ...claims }), claims, ENV);
    return { principal, authorization: { allowed: true, role: "user" } };
}
const portal = () => caller({ azp: PORTAL_CLIENT, scp: "access_as_user" });
const mcp = () => caller({ azp: MCP_CLIENT, scp: "access_as_user" });

function fixture() {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime._recordAudit = () => {};
    runtime._runAsMeWorkerFence = async () => ({ ok: true });
    const writes = [];
    runtime.transport.createSession = async (opts) => { writes.push(["createSession", opts]); return { sessionId: "s1" }; };
    runtime.transport.createSessionForAgent = async (name, opts) => { writes.push(["createSessionForAgent", name, opts]); return { sessionId: "s2" }; };
    runtime.transport.createSessionForWorkflow = async (opts) => { writes.push(["createSessionForWorkflow", opts]); return { sessionId: "s3" }; };
    return { runtime, writes };
}

async function refusal(promise) {
    try { await promise; } catch (error) { return { code: error.code, status: error.status, message: error.message }; }
    return null;
}

test("RC-1 only a verified azp or appid names the client; a scope never matches and never lifts the restriction", () => {
    assert.equal(isRestrictedClient(caller({ azp: PORTAL_CLIENT, scp: MCP_CLIENT })), false, "a restricted id in scp does not match");
    assert.equal(isRestrictedClient(caller({ azp: MCP_CLIENT, scp: `${PORTAL_CLIENT} access_as_user` })), true, "scp cannot lift it");
    assert.equal(isRestrictedClient(caller({ appid: MCP_CLIENT })), true, "a v1 token's appid names the client");
    assert.equal(isRestrictedClient(caller({ appid: PORTAL_CLIENT })), false);
    assert.equal(isRestrictedClient(caller({ azp: MCP_CLIENT, appid: PORTAL_CLIENT })), true, "azp decides when both are present");
});

test("RC-2 a token whose client cannot be established is restricted", () => {
    for (const claims of [{}, { scp: "access_as_user" }, { azp: "" }, { azp: "   ", appid: "" }, { azp: 42 }]) {
        assert.equal(isRestrictedClient(caller(claims)), true, JSON.stringify(claims));
    }
});

test("RC-3 a restricted caller's discovery omits owner-bound identities and shows no trace of them", async () => {
    const { runtime } = fixture();
    const restricted = await runtime.call("listBindableIdentities", {}, mcp());
    assert.deepEqual(restricted, { identities: [{ id: "cluster", label: "As Cluster", default: false }] });
    assert.equal(JSON.stringify(restricted).includes("user"), false, "no id, label, default flag or unavailable row of it");
    assert.equal(JSON.stringify(await runtime.call("listBindableIdentities", {}, caller({}))), JSON.stringify(restricted),
        "an unestablished client sees the same");
    const shown = await runtime.call("listBindableIdentities", {}, portal());
    assert.deepEqual(shown.identities.map((i) => i.id), ["user", "cluster"], "a portal token sees both");
});

test("RC-4 a restricted caller's bind and create give the unknown-identity 403, the omitted owner-bound default included; nothing is written", async () => {
    const { runtime, writes } = fixture();
    const unknown = await refusal(runtime.call("createSession", { identityId: "never-registered" }, mcp()));
    assert.equal(unknown?.status, 403);
    for (const [label, method, params] of [
        ["explicit owner-bound id", "createSession", { identityId: "user" }],
        ["omitted selector (owner-bound default)", "createSession", {}],
        ["named create operation", "createSessionWithIdentity", { identity: "user" }],
        ["named agent", "createSessionForAgent", { agentName: "reader", identityId: "user" }],
        ["named agent, omitted selector", "createSessionForAgent", { agentName: "reader" }],
        ["Workflow, omitted selector", "createSessionForWorkflow", { ref: "pkg/wf" }],
    ]) {
        for (const who of [mcp(), caller({ scp: "access_as_user" })]) {
            assert.deepEqual(await refusal(runtime.call(method, params, who)), unknown, label);
        }
    }
    assert.deepEqual(writes, [], "no create reached the writer");
    // The ambient identity stays available to a restricted caller, and its create carries the restriction to the writer.
    await runtime.call("createSession", { identityId: "cluster" }, mcp());
    assert.equal(writes.length, 1);
    assert.equal(writes[0][1].identityBindContext.restrictedClient, true);
});

test("RC-5 a portal token still binds and creates an owner-bound identity, default and explicit", async () => {
    const { runtime, writes } = fixture();
    await runtime.call("createSession", { identityId: "user" }, portal());
    await runtime.call("createSession", {}, portal());
    assert.equal(writes.length, 2);
    for (const [, opts] of writes) {
        assert.equal(opts.visibility, "private");
        assert.equal(Object.hasOwn(opts.identityBindContext, "restrictedClient"), false);
    }
});

test("RC-6 startup: Run-as-me registered with Entra sign-in and no restricted client list refuse to start, naming the setting; a registry without Run-as-me, nothing changes", () => {
    for (const value of [undefined, "", " , "]) {
        const env = { ...(value === undefined ? {} : { [RESTRICTED_CLIENT_IDS_SETTING]: value }) };
        assert.throws(() => assertClientRestrictionConfigured(env, "entra"), (err) => err.message.includes(RESTRICTED_CLIENT_IDS_SETTING)
            && err.code === "PORTAL_CONFIG_INVALID", String(value));
    }
    assert.doesNotThrow(() => assertClientRestrictionConfigured({ ...ENV }, "entra"));
    withIdentityRegistry(false, () => {
        assert.doesNotThrow(() => assertClientRestrictionConfigured({}, "entra"), "identity sessions off: as main");
        assert.doesNotThrow(() => assertClientRestrictionConfigured({ PILOTSWARM_IDENTITY_SESSIONS: "0" }, "entra"));
    });
    // withIdentityRegistry restored an empty registry; this file's own deployment comes back for the tests after.
    registerDeployment();
});

test("RC-7 client ids compare as GUIDs: either casing matches, a non-GUID claim is unestablished, and a malformed list restricts everyone and stops startup", () => {
    const upperEnv = { [RESTRICTED_CLIENT_IDS_SETTING]: MCP_CLIENT.toUpperCase() };
    const stamped = (claims, env) => isRestrictedClient({ principal: stampClientRestriction(normalizeEntraPrincipal({ oid: "o", ...claims }), claims, env) });
    assert.equal(stamped({ azp: MCP_CLIENT }, upperEnv), true, "lowercase claim, uppercase list");
    assert.equal(stamped({ azp: MCP_CLIENT.toUpperCase() }, ENV), true, "uppercase claim, lowercase list");
    assert.equal(stamped({ appid: ` ${MCP_CLIENT.toUpperCase()} ` }, ENV), true, "padded appid");
    assert.equal(stamped({ azp: PORTAL_CLIENT.toUpperCase() }, ENV), false, "the portal client in any casing is not restricted");
    assert.equal(stamped({ azp: "mcp-client" }, ENV), true, "a client that is not a GUID is unestablished");
    const malformed = { [RESTRICTED_CLIENT_IDS_SETTING]: `${MCP_CLIENT},not-a-guid` };
    assert.equal(stamped({ azp: PORTAL_CLIENT }, malformed), true, "a malformed list restricts every caller");
    assert.throws(() => assertClientRestrictionConfigured(malformed, "entra"),
        (err) => err.code === "PORTAL_CONFIG_INVALID" && err.message.includes(RESTRICTED_CLIENT_IDS_SETTING) && !err.message.includes("not-a-guid"));
});

test("RC-8 a principal with no recorded client (another provider, a direct call) is restricted; only a recorded unrestricted client is not", async () => {
    assert.equal(isRestrictedClient({ principal: { provider: "proxy", subject: "alice" } }), true);
    assert.equal(isRestrictedClient(null), true);
    const { runtime, writes } = fixture();
    const plain = { principal: { provider: "proxy", subject: "alice-oid" }, authorization: { allowed: true, role: "user" } };
    assert.deepEqual(await runtime.call("listBindableIdentities", {}, plain), { identities: [{ id: "cluster", label: "As Cluster", default: false }] });
    const unknown = await refusal(runtime.call("createSession", { identityId: "never-registered" }, plain));
    assert.deepEqual(await refusal(runtime.call("createSession", {}, plain)), unknown);
    assert.deepEqual(await refusal(runtime.call("createSessionForWorkflowWithIdentity", { ref: "pkg/wf", identity: "user" }, plain)), unknown,
        "the Workflow route withholds an owner-bound identity from a restricted client");
    assert.deepEqual(writes, []);
});

test("RC-9 W3: an interactive portal caller's Workflow create binds the implicit owner-bound default for that caller; an authenticated MCP caller gets the unknown-identity 403 and nothing is written", async () => {
    const { runtime, writes } = fixture();
    runtime.transport.createSessionForWorkflow = async (ref, opts) => { writes.push(["createSessionForWorkflow", ref, opts]); return { sessionId: "s3" }; };
    const unknown = await refusal(runtime.call("createSession", { identityId: "never-registered" }, mcp()));
    for (const [method, params] of [["createSessionForWorkflow", { ref: "pkg/wf" }], ["createSessionForWorkflow", { ref: "pkg/wf", identityId: "user" }], ["createSessionForWorkflowWithIdentity", { ref: "pkg/wf", identity: "user" }]]) {
        assert.deepEqual(await refusal(runtime.call(method, params, mcp())), unknown, JSON.stringify(params));
    }
    assert.deepEqual(writes, [], "no restricted create reached the writer");
    await runtime.call("createSessionForWorkflow", { ref: "pkg/wf", visibility: "shared_write" }, portal());
    assert.equal(writes.length, 1);
    const [, ref, opts] = writes[0];
    assert.equal(ref, "pkg/wf");
    assert.equal(opts.owner?.subject, "alice-oid", "bound for the signed-in caller");
    assert.equal(opts.visibility, "private", "an owner-bound tree is private");
    assert.deepEqual(opts.identityBindContext, { surface: "portal", route: "workflow", personSignedIn: true });
    assert.equal(opts.identityId, undefined, "the omitted selector stays omitted; the writer resolves the same default");
});

// ─── REQ16 visibility rule (team/owner/req/asme-visibility-rule) ──────────────────────────────────────────────────
// As Me is visible whenever the caller is signed in as a person; hidden for shared or service bearer tokens.

const SERVICE_CLIENT = "44444444-4444-4444-4444-444444444444";
const appOnly = (extra = {}) => caller({ azp: SERVICE_CLIENT, roles: ["user"], ...extra });

test("RQ16-1 personSignedIn: only a verified delegated token from an unrestricted client, or a dev persona, is a person", () => {
    assert.equal(personSignedIn(portal()), true, "portal Entra login (delegated, scp)");
    assert.equal(personSignedIn(caller({ appid: PORTAL_CLIENT, scp: "access_as_user" })), true, "a v1 delegated token");
    assert.equal(personSignedIn(appOnly()), false, "app-only token: roles, no scp, unlisted client");
    assert.equal(personSignedIn(appOnly({ idtyp: "app" })), false, "app-only token marked idtyp app");
    assert.equal(personSignedIn(caller({ azp: SERVICE_CLIENT, scp: "access_as_user", idtyp: "app" })), false, "idtyp app wins over scp");
    for (const scp of ["", "   ", 42, ["access_as_user"]]) assert.equal(personSignedIn(caller({ azp: PORTAL_CLIENT, scp })), false, JSON.stringify(scp));
    assert.equal(personSignedIn(mcp()), false, "a listed client, even with a delegated token");
    assert.equal(personSignedIn(caller({ scp: "access_as_user" })), false, "no established client");
    const dev = { principal: stampTrustedInteractiveClient({ provider: "dev", subject: "alice" }), authorization: { allowed: true, role: "user" } };
    assert.equal(personSignedIn(dev), true, "the dev provider's local persona");
    for (const ctx of [null, undefined, {}, { principal: null }, { principal: { provider: "entra", subject: "alice-oid", personSignedIn: true } },
        { principal: { provider: "entra", subject: "alice-oid" }, personSignedIn: true }]) {
        assert.equal(personSignedIn(ctx), false, `an unstamped principal or a plain field never makes a person: ${JSON.stringify(ctx)}`);
    }
});

test("RQ16-2 [REQ16-PROXY] a principal from the authenticating proxy is not a person (Andrew's REQ16-PROXY, leaning no person)", async () => {
    const proxy = { principal: { provider: "proxy", subject: "alice-oid", roles: ["user"] }, authorization: { allowed: true, role: "user" } };
    assert.equal(personSignedIn(proxy), false);
    const { runtime } = fixture();
    assert.deepEqual((await runtime.call("listBindableIdentities", {}, proxy)).identities.map((i) => i.id), ["cluster"]);
});

test("RQ16-3 discovery: a person sees As Me; an app-only service token does not, with the restricted body", async () => {
    const { runtime } = fixture();
    assert.deepEqual((await runtime.call("listBindableIdentities", {}, portal())).identities.map((i) => i.id), ["user", "cluster"]);
    const restricted = JSON.stringify(await runtime.call("listBindableIdentities", {}, mcp()));
    for (const who of [appOnly(), appOnly({ idtyp: "app" })]) {
        assert.equal(JSON.stringify(await runtime.call("listBindableIdentities", {}, who)), restricted, "the same body as a restricted client");
    }
});

test("RQ16-4 every portal create route stamps whether a verified person signed in; a request cannot set it", async () => {
    const { runtime, writes } = fixture();
    runtime.transport.createSessionForWorkflow = async (ref, opts) => { writes.push(["createSessionForWorkflow", ref, opts]); return { sessionId: "s3" }; };
    const forged = { personSignedIn: true };
    // START-ID: a bind context in the request is an override, refused before any write (it never sets the stamp).
    for (const [method, params] of [["createSession", {}], ["createSessionForAgent", { agentName: "reader" }], ["createSessionForWorkflow", { ref: "pkg/wf" }]]) {
        const got = await refusal(runtime.call(method, { ...params, identityId: "cluster", identityBindContext: { surface: "portal", route: "generic", personSignedIn: true } }, appOnly()));
        assert.equal(got?.code, "IDENTITY_SELECTOR_INVALID", method);
    }
    assert.deepEqual(writes, []);
    for (const [who, person] of [[portal(), true], [appOnly(), false], [mcp(), false]]) {
        writes.length = 0;
        await runtime.call("createSession", { identityId: "cluster", ...forged }, who);
        await runtime.call("createSessionForAgent", { agentName: "reader", identityId: "cluster", ...forged }, who);
        await runtime.call("createSessionForWorkflow", { ref: "pkg/wf", identityId: "cluster", ...forged }, who);
        assert.equal(writes.length, 3);
        for (const write of writes) assert.equal(write.at(-1).identityBindContext.personSignedIn, person, `${write[0]} ${person}`);
    }
});

test("RQ16-5 [R-Q1] an app-only service token cannot create an owner-bound root either: the unknown-identity 403, nothing written; a person still can", async () => {
    const { runtime, writes } = fixture();
    runtime.transport.createSessionForWorkflow = async (ref, opts) => { writes.push(["createSessionForWorkflow", ref, opts]); return { sessionId: "s3" }; };
    const unknown = await refusal(runtime.call("createSession", { identityId: "never-registered" }, appOnly()));
    assert.equal(unknown?.status, 403);
    for (const [label, method, params] of [
        ["explicit owner-bound id", "createSession", { identityId: "user" }],
        ["omitted selector (owner-bound default)", "createSession", {}],
        ["named create operation", "createSessionWithIdentity", { identity: "user" }],
        ["named agent", "createSessionForAgent", { agentName: "reader", identityId: "user" }],
        ["Workflow", "createSessionForWorkflow", { ref: "pkg/wf", identityId: "user" }],
    ]) {
        for (const who of [appOnly(), appOnly({ idtyp: "app" })]) assert.deepEqual(await refusal(runtime.call(method, params, who)), unknown, label);
    }
    assert.deepEqual(writes, [], "no refused create reached the writer");
    await runtime.call("createSession", { identityId: "user" }, portal());
    assert.equal(writes.length, 1, "a signed-in person still creates As Me");
});
