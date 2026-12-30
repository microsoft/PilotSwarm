/**
 * WO-457-IDENTITY-MODEL step A: the bind check at the authoritative create boundary (PilotSwarmClient.createSession,
 * which every root writer reaches: portal REST and RPC through the host transport, MCP, SDK and the worker).
 *
 * Run: node --test test/unit/identity-bind-create.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmClient } from "../../dist/client.js";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider, identityRegistry,
} from "../../dist/identity-registry.js";
import { identityRegistryFor } from "../helpers/identity-registry.mjs";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

const ANDREW = Object.freeze({ provider: "entra:tenant-a", subject: "andrew" });
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";

function withFlag(t) {
    identityRegistryFor(t, true);
}

/** A two-identity deployment whose bind rules the test can flip between list and create. */
function deployment(t, { userCanBind = () => true, clusterCanBind = () => true, userFeatures } = {}) {
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true,
        policy: { sharing: "allowed", canBind: (p, ctx) => clusterCanBind(p, ctx) } });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: (p, ctx) => userCanBind(p, ctx), ...(userFeatures ? { features: userFeatures } : {}) } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: process.env });
}

/** The provider pin the CMS stores for a root of each identity these tests register: its built-in provider's key. */
const PIN = { default: "ambient", cluster: "ambient", user: "owner-token-broker" };
const pinOf = (r) => (r.identity ? PIN[r.identity] ?? null : null);

/** A catalog that records every side effect; any token-store or grant read fails the test. */
function recordingCatalog(rows = {}) {
    const writes = [];
    const records = new Map(Object.entries(rows));
    return {
        writes,
        records,
        identitySchemaAvailable: () => true,
        identityTokenStore() { throw new Error("binding must not read the token store"); },
        ...NO_SANDBOX,
        async createSession(id, opts) {
            writes.push({ id, opts });
            records.set(id, { sessionId: id, ...opts, identity: opts.identityId ?? null, mode: opts.identityMode ?? "default" });
        },
        async getSession(id) {
            const r = records.get(id);
            return r ? { sessionId: id, sessionKind: "agent", parentSessionId: r.parentSessionId ?? null, state: "pending", isSystem: false, owner: r.owner ?? null, identityMode: r.mode,
                ...(r.identity ? { identityId: r.identity, identityBinding: pinOf(r) } : {}) } : null;
        },
        async getSessionCreationConfig() { return null; },
        async getSessionIdentity(id) {
            const r = records.get(id);
            return r ? { mode: r.mode, provider: r.owner?.provider ?? null, subject: r.owner?.subject ?? null, rootSessionId: id, identity: r.identity, binding: pinOf(r) } : null;
        },
        async updateSession() {},
        async recordEvents() {},
    };
}

function client(catalog) {
    const c = new PilotSwarmClient({});
    c._catalog = catalog;
    return c;
}

async function refusal(fn) {
    try { await fn(); } catch (error) { return { code: error.code, status: error.status, message: error.message }; }
    return null;
}

const WRITERS = [
    ["portal REST/RPC generic", { surface: "portal", route: "generic" }],
    ["portal agent", { surface: "portal", route: "agent", agentName: "analyst" }],
    ["worker create_agent_session", { surface: "worker", route: "agent", agentName: "analyst" }],
    ["SDK direct", { surface: "sdk", route: "generic" }],
];

test("GET bindable then permission revoked: every create writer gives the same 403 as a guessed id, with no row, queue or credential", async (t) => {
    withFlag(t);
    let allowed = true;
    deployment(t, { userCanBind: () => allowed });
    assert.ok(identityRegistry().listBindable(ANDREW, { surface: "portal", route: "discovery" }).identities.some((row) => row.id === "user"));
    allowed = false;
    for (const [label, ctx] of WRITERS) {
        const catalog = recordingCatalog();
        const c = client(catalog);
        const revoked = await refusal(() => c.createSession({ owner: ANDREW, identityId: "user", identityBindContext: ctx }));
        const guessed = await refusal(() => c.createSession({ owner: ANDREW, identityId: "not-registered", identityBindContext: ctx }));
        assert.deepEqual(revoked, guessed, label);
        assert.deepEqual(revoked, { code: "IDENTITY_NOT_BINDABLE", status: 403, message: "This identity is not available for binding." }, label);
        // A retry asks again and is refused again; nothing was ever written.
        assert.deepEqual(await refusal(() => c.createSession({ owner: ANDREW, identityId: "user", identityBindContext: ctx })), revoked, `${label} retry`);
        assert.equal(catalog.writes.length, 0, `${label}: no row`);
    }
});

test("an omitted selector binds the default and still meets its bind rule; a denied default has no substitute", async (t) => {
    withFlag(t);
    let clusterAllowed = true;
    deployment(t, { clusterCanBind: () => clusterAllowed });
    const catalog = recordingCatalog();
    await client(catalog).createSession({ sessionId: "r1", owner: ANDREW });
    assert.equal(catalog.writes[0].opts.identityId, "cluster");
    assert.equal(catalog.writes[0].opts.identityMode, undefined);
    clusterAllowed = false;
    const denied = await refusal(() => client(catalog).createSession({ sessionId: "r2", owner: ANDREW }));
    assert.equal(denied.code, "IDENTITY_NOT_BINDABLE");
    assert.equal(catalog.writes.length, 1, "the denied create wrote nothing");
});

test("As Me is selectable without consent: create binds it with no token read, and stores the owner-bound projection, private", async (t) => {
    withFlag(t);
    deployment(t);
    const catalog = recordingCatalog();
    await client(catalog).createSession({ sessionId: "me1", owner: ANDREW, identityId: "user", visibility: "shared_read",
        identityBindContext: { surface: "portal", route: "generic" } });
    const { opts } = catalog.writes[0];
    assert.equal(opts.identityId, "user");
    assert.equal(opts.identityMode, "user");
    assert.equal(opts.visibility, "private", "a private identity's tree is created private");
});

test("MCP never binds an owner-bound identity, on the generic and the Workflow route", async (t) => {
    withFlag(t);
    deployment(t);
    const catalog = recordingCatalog();
    for (const route of ["generic", "workflow"]) {
        assert.equal((await refusal(() => client(catalog).createSession({ owner: ANDREW, identityId: "user",
            identityBindContext: { surface: "mcp", route } }))).code, "IDENTITY_NOT_BINDABLE", route);
    }
    assert.equal(catalog.writes.length, 0);
});

test("W3: a Workflow root binds its signed-in owner's owner-bound identity through the same create path as any root", async (t) => {
    withFlag(t);
    deployment(t);
    for (const surface of ["portal", "sdk"]) {
        const catalog = recordingCatalog();
        await client(catalog).createSession({ sessionId: `wf-${surface}`, owner: ANDREW, identityId: "user", visibility: "shared_read",
            identityBindContext: { surface, route: "workflow" } });
        assert.equal(catalog.writes.length, 1, surface);
        const { opts } = catalog.writes[0];
        assert.equal(opts.identityId, "user", surface);
        assert.equal(opts.identityMode, "user", surface);
        assert.equal(opts.visibility, "private", `${surface}: the tree is created private`);
        assert.deepEqual(opts.owner, ANDREW, `${surface}: the owner is the signed-in person`);
        assert.ok(opts.identityAdmission, `${surface}: admitted at the create boundary`);
    }
});

test("W3: a Workflow root as an owner-bound identity is refused with no signed-in owner, for a restricted client, when the bind rule says no, and when Workflows are off as you; nothing is written", async (t) => {
    withFlag(t);
    let userAllowed = true;
    deployment(t, { userCanBind: () => userAllowed });
    const route = { surface: "portal", route: "workflow" };
    const catalog = recordingCatalog();
    assert.equal((await refusal(() => client(catalog).createSession({ identityId: "user", identityBindContext: route }))).code,
        "IDENTITY_SESSION_DENIED", "no signed-in owner");
    assert.equal((await refusal(() => client(catalog).createSession({ owner: ANDREW, identityId: "user",
        identityBindContext: { ...route, restrictedClient: true } }))).code, "IDENTITY_NOT_BINDABLE", "restricted client");
    userAllowed = false;
    assert.equal((await refusal(() => client(catalog).createSession({ owner: ANDREW, identityId: "user", identityBindContext: route }))).code,
        "IDENTITY_NOT_BINDABLE", "bind rule");
    userAllowed = true;
    // The owner-bound identity declares no Workflows (policy.features.workflows false).
    deployment(t, { userCanBind: () => userAllowed, userFeatures: { workflows: false } });
    const off = await refusal(() => client(catalog).createSession({ owner: ANDREW, identityId: "user", identityBindContext: route }));
    assert.equal(off?.code, "IDENTITY_SESSION_DENIED", "Workflows off as you");
    assert.match(off.message, /does not run Workflows with this identity/);
    // The same owner still creates a Generic root as an owner-bound identity: the feature governs Workflows only.
    await client(catalog).createSession({ sessionId: "generic-ok", owner: ANDREW, identityId: "user",
        identityBindContext: { surface: "portal", route: "generic" } });
    assert.deepEqual(catalog.writes.map((w) => w.id), ["generic-ok"], "no refused Workflow create wrote a row");
});

test("W3: a Workflow root selects its identity with identityId only; the legacy identityMode selector is refused on the Workflow route and nothing is written", async (t) => {
    withFlag(t);
    deployment(t);
    const catalog = recordingCatalog();
    for (const surface of ["portal", "sdk"]) {
        const refused = await refusal(() => client(catalog).createSession({ owner: ANDREW, identityMode: "user",
            identityBindContext: { surface, route: "workflow" } }));
        assert.equal(refused?.code, "IDENTITY_SELECTOR_INVALID", surface);
    }
    assert.equal(catalog.writes.length, 0);
});

test("W3: an implicit owner-bound default binds a Workflow root for its signed-in owner and is never downgraded without one", async (t) => {
    withFlag(t);
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), default: true,
        policy: { ownerBound: true, sharing: "private" } });
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: process.env });
    const route = { surface: "sdk", route: "workflow" };
    const catalog = recordingCatalog();
    await client(catalog).createSession({ sessionId: "wf-implicit", owner: ANDREW, identityBindContext: route });
    assert.equal(catalog.writes[0].opts.identityId, "user");
    assert.equal(catalog.writes[0].opts.identityMode, "user");
    assert.equal(catalog.writes[0].opts.visibility, "private");
    const none = await refusal(() => client(catalog).createSession({ sessionId: "wf-nobody", identityBindContext: route }));
    assert.equal(none?.code, "IDENTITY_SESSION_DENIED", "no owner: refused, not bound to the deployment's own credentials");
    const mcp = await refusal(() => client(catalog).createSession({ sessionId: "wf-mcp", owner: ANDREW,
        identityBindContext: { surface: "mcp", route: "workflow" } }));
    assert.equal(mcp?.code, "IDENTITY_NOT_BINDABLE", "an authenticated MCP request: refused, not bound to the deployment's own credentials");
    assert.deepEqual(catalog.writes.map((w) => w.id), ["wf-implicit"]);
});

test("a child inherits: any identityId there is refused (START-ID R2 = A), even the parent's own; nothing written", async (t) => {
    withFlag(t);
    deployment(t);
    const catalog = recordingCatalog({ root: { owner: null, identity: "cluster", mode: "default" } });
    const c = client(catalog);
    const child = { code: "IDENTITY_SELECTOR_INVALID", status: 400, message: "Child sessions inherit their parent’s identity." };
    const mismatch = await refusal(() => c.createSession({ parentSessionId: "root", identityId: "user" }));
    assert.deepEqual(mismatch, child);
    assert.deepEqual(await refusal(() => c.createSession({ sessionId: "kid", parentSessionId: "root", identityId: "cluster" })), child);
    assert.equal(catalog.writes.length, 0);
    await c.createSession({ sessionId: "kid", parentSessionId: "root" });
    assert.equal(catalog.writes.length, 1);
    assert.equal(catalog.writes[0].opts.identityId, undefined, "a child never asks for a name: the trigger copies its parent's");
});

test("a throwing bind rule at create is the fixed 503 and writes nothing", async (t) => {
    withFlag(t);
    deployment(t, { userCanBind: () => { throw new Error("upstream detail token=abc"); } });
    const catalog = recordingCatalog();
    const failed = await refusal(() => client(catalog).createSession({ owner: ANDREW, identityId: "user" }));
    assert.deepEqual(failed, { code: "IDENTITY_BIND_CHECK_UNAVAILABLE", status: 503, message: "Identity selection is temporarily unavailable." });
    assert.equal(catalog.writes.length, 0);
});

test("legacy identityMode keeps its existing refusals first (no Run-as-me registered), then binds only through the designated identity", async (t) => {
    identityRegistryFor(t, false);
    const catalog = recordingCatalog();
    const off = await refusal(() => client(catalog).createSession({ owner: ANDREW, identityMode: "user" }));
    assert.equal(off.code, "IDENTITY_SELECTOR_INVALID", "START-ID: identityMode is retired, refused by presence before any other check");
    assert.equal(catalog.writes.length, 0);
});

test("the worker seals the registry in its constructor, before plugins, MCP servers or requests: a later registration throws", async (t) => {
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    const { PilotSwarmWorker } = await import("../../dist/worker.js");
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    new PilotSwarmWorker({ store: "postgres://127.0.0.1:1/none" });
    assert.deepEqual(identityRegistry().ids(), ["cluster"]);
    assert.throws(() => registerIdentity({ id: "late", label: "Late", provider: ambientProvider() }), { code: "IDENTITY_REGISTRY_SEALED" });
    // An inconsistent registration stops the worker in its constructor; it never falls back to the implicit identity.
    resetIdentityRegistryForTests();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    assert.throws(() => new PilotSwarmWorker({ store: "postgres://127.0.0.1:1/none" }), { code: "IDENTITY_REGISTRY_INVALID" });
});

test("IDR-ROOT-1 the catalog makes no owner-bound parentless root without the create boundary's admission for exactly it", async (t) => {
    withFlag(t);
    deployment(t);
    const { PgSessionCatalog } = await import("../../dist/cms.js");
    const { admitIdentityRoot, isAdmittedIdentityRoot } = await import("../../dist/identity-registry.js");
    const touched = [];
    const pg = Object.create(PgSessionCatalog.prototype);
    for (const name of ["pool", "sql"]) {
        Object.defineProperty(pg, name, { get() { touched.push(name); throw Object.assign(new Error("storage reached"), { code: "STORAGE_REACHED" }); } });
    }
    const attempt = async (sessionId, opts) => {
        touched.length = 0;
        const refused = await refusal(() => pg.createSession(sessionId, { owner: ANDREW, ...opts }));
        return { refused, touched: [...touched] };
    };
    for (const [label, sessionId, opts] of [
        ["no admission", "root-1", { identityId: "user" }],
        ["a forged admission", "root-1", { identityId: "user", identityAdmission: { sessionId: "root-1", identityId: "user", fingerprint: identityRegistry().fingerprint } }],
        ["an admission for another session", "root-1", { identityId: "user", identityAdmission: admitIdentityRoot("root-2", "user") }],
        ["an admission for another identity", "root-1", { identityId: "user", identityAdmission: admitIdentityRoot("root-1", "cluster") }],
        ["a trusted bootstrap that is not exactly true", "root-1", { identityId: "user", trustedBootstrap: "yes" }],
    ]) {
        const { refused, touched: reached } = await attempt(sessionId, opts);
        assert.equal(refused?.code, "IDENTITY_SESSION_DENIED", label);
        assert.equal(refused?.status, 403, label);
        assert.deepEqual(reached, [], `${label}: nothing read or written`);
    }
    for (const [label, sessionId, opts] of [
        ["its own admission", "root-1", { identityId: "user", identityPin: "owner-token-broker", identityAdmission: admitIdentityRoot("root-1", "user") }],
        ["an explicit trusted bootstrap", "root-1", { identityId: "user", identityPin: "owner-token-broker", trustedBootstrap: true }],
        ["an ambient root", "root-3", { identityId: "cluster", identityPin: "ambient" }],
        ["a child (its parent is locked and checked in the transaction)", "child-1", { parentSessionId: "root-1" }],
    ]) {
        const { refused } = await attempt(sessionId, opts);
        assert.equal(refused?.code, "STORAGE_REACHED", label);
    }
    // BC14: an admitted root without its verified pin, or with another provider's, is refused before storage is reached.
    for (const [label, sessionId, opts] of [
        ["its own admission, no pin", "root-1", { identityId: "user", identityAdmission: admitIdentityRoot("root-1", "user") }],
        ["an ambient root, no pin", "root-3", { identityId: "cluster" }],
        ["an ambient root, the broker's pin", "root-3", { identityId: "cluster", identityPin: "owner-token-broker" }],
    ]) {
        const { refused, touched: reached } = await attempt(sessionId, opts);
        assert.equal(refused?.code, "IDENTITY_BINDING_REQUIRED", label);
        assert.deepEqual(reached, [], `${label}: nothing read or written`);
    }
    // The create boundary issues the admission for the root it bind-checked.
    const catalog = recordingCatalog();
    await client(catalog).createSession({ sessionId: "me2", owner: ANDREW, identityId: "user", identityBindContext: { surface: "portal", route: "generic" } });
    assert.equal(isAdmittedIdentityRoot(catalog.writes[0].opts.identityAdmission, "me2", "user"), true);
});

test("IDR-RC-1 the writer withholds owner-bound identities from a restricted client (registry skew included): same 403 as an unknown id, nothing written, discovery shows no trace", async (t) => {
    withFlag(t);
    deployment(t);
    const catalog = recordingCatalog();
    const c = client(catalog);
    const restricted = { surface: "portal", route: "generic", restrictedClient: true };
    const unknown = await refusal(() => c.createSession({ owner: ANDREW, identityId: "not-registered", identityBindContext: restricted }));
    assert.equal(unknown?.status, 403);
    for (const [label, config] of [
        ["explicit owner-bound id", { identityId: "user" }],
        ["identity option", { identity: "user" }],
        ["agent route", { identityId: "user", identityBindContext: { surface: "portal", route: "agent", agentName: "analyst", restrictedClient: true } }],
    ]) {
        assert.deepEqual(await refusal(() => c.createSession({ owner: ANDREW, identityBindContext: restricted, ...config })), unknown, label);
    }
    assert.equal(catalog.writes.length, 0, "no row");
    const listed = identityRegistry().listBindable(ANDREW, { surface: "portal", route: "discovery", restrictedClient: true });
    assert.deepEqual(listed, { identities: [{ id: "cluster", label: "As Cluster", default: true }] });
    // The ambient identity still binds for the restricted client; an unrestricted caller still binds the owner-bound one.
    await c.createSession({ sessionId: "rc-cluster", owner: ANDREW, identityBindContext: restricted });
    await c.createSession({ sessionId: "rc-user", owner: ANDREW, identityId: "user", identityBindContext: { surface: "portal", route: "generic" } });
    assert.deepEqual(catalog.writes.map((w) => w.opts.identityId), ["cluster", "user"]);
});

test("IDR-MA-1 a managed named-agent create binds the ambient default with no Run-as-me bind check and no token or broker read", async (t) => {
    withFlag(t);
    const binds = { user: 0, cluster: 0 };
    deployment(t, { userCanBind: () => { binds.user += 1; return true; }, clusterCanBind: () => { binds.cluster += 1; return true; } });
    const catalog = recordingCatalog();
    const reads = { tokenStore: 0, grants: 0 };
    catalog.identityTokenStore = () => { reads.tokenStore += 1; throw new Error("a managed create must not read the token store"); };
    catalog.getIdentityGrant = async () => { reads.grants += 1; throw new Error("a managed create must not read a grant"); };
    const c = new PilotSwarmClient({ allowedAgentNames: ["analyst"] });
    c._catalog = catalog;
    for (const [label, selector] of [["omitted selector", {}], ["identity option, ambient", { identity: "cluster" }], ["explicit ambient id", { identityId: "cluster" }]]) {
        binds.user = 0;
        binds.cluster = 0;
        const before = catalog.writes.length;
        const session = await c.createSessionForAgent("analyst", { owner: ANDREW, ...selector,
            identityBindContext: { surface: "portal", route: "agent", agentName: "analyst" } });
        assert.ok(session?.sessionId, label);
        assert.equal(catalog.writes.length, before + 1, `${label}: one row`);
        const { opts } = catalog.writes[before];
        assert.equal(opts.identityId, "cluster", label);
        assert.equal(opts.identityMode, undefined, `${label}: no owner-bound projection`);
        assert.notEqual(opts.visibility, "private", `${label}: not forced private`);
        assert.equal(binds.user, 0, `${label}: the owner-bound identity's bind rule never runs`);
        assert.ok(binds.cluster >= 1, `${label}: the ambient identity's bind rule decides`);
    }
    assert.deepEqual(reads, { tokenStore: 0, grants: 0 }, "no owner-token store (the broker's only source) or grant read");
});
