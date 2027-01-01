/**
 * Deployment-defined identities (row 1): the registry is the only source of identities.
 *
 * - Only "default" is implicit; "user" and every other id exist only when the deployment registers them.
 * - Discovery, create (selector or none) and the stored row's resolution go through the sealed registry, for registries
 *   of 1, 2 and 5 identities. The exact id is what the create writes and what the row resolves back to.
 * - Bad, unknown or disagreeing selectors refuse before the catalog is touched.
 * - PilotSwarm rejects removed or mode-incompatible identity ids: such a stored row resolves to nothing and its turn is refused
 *   before any effect, whatever its mode.
 *
 * Run: node --test test/unit/identity-req-registry.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "../../dist/index.js";
import * as registryModule from "../../dist/identity-registry.js";
import * as sessions from "../../dist/identity-sessions.js";
import { PilotSwarmClient } from "../../dist/client.js";
import { SessionManager } from "../../dist/session-manager.js";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

const {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider,
} = registryModule;

const OWNER = Object.freeze({ provider: "test-idp", subject: "owner-1" });
const LIST = Object.freeze({ surface: "rest", route: "discovery" });
const REST = Object.freeze({ surface: "rest", route: "generic" });

function fresh(t) {
    resetIdentityRegistryForTests();
    sessions.setLegacyIdentityPins(null);
    t?.after(() => { resetIdentityRegistryForTests(); sessions.setLegacyIdentityPins(null); });
}
function code(fn) {
    try { fn(); } catch (error) { return error.code ?? String(error); }
    return null;
}
async function refusal(fn) {
    try { await fn(); } catch (error) { return error.code ?? String(error); }
    return null;
}
function customProvider(id) {
    return { id, async getToken() { return { token: id }; } };
}

/** Each identity a table registry may hold, as a deployment registers it. */
const REGISTRATIONS = {
    default: { id: "default", label: "Default", provider: ambientProvider(), default: true },
    reader: { id: "reader", label: "Reader", provider: ambientProvider() },
    writer: { id: "writer", label: "Writer", provider: customProvider("docs") },
    user: { id: "user", label: "User", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: (principal) => principal !== null } },
    x: { id: "x", label: "X", provider: customProvider("notes") },
};
const KIND = { default: "ambient", reader: "ambient", writer: "custom", user: "owner-token-broker", x: "custom" };
/** The provider pin a root of `id` stores at creation: its built-in provider's key; a custom provider has no binding pin. */
const PIN = (id) => (KIND[id] === "ambient" || KIND[id] === "owner-token-broker" ? KIND[id] : null);

/** Seal a registry of exactly `ids`; ["default"] alone is the implicit registry (nothing registered). */
function sealOf(ids, overrides = {}) {
    resetIdentityRegistryForTests();
    if (ids.length === 1 && ids[0] === "default" && !overrides.default) return sealIdentityRegistry();
    for (const id of ids) registerIdentity({ ...REGISTRATIONS[id], ...(overrides[id] ?? {}) });
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}

const TABLE = [
    { name: "1 identity (implicit)", ids: ["default"] },
    { name: "2 identities", ids: ["default", "user"] },
    { name: "5 identities", ids: ["default", "reader", "writer", "user", "x"] },
];

/** A catalog that records the create and answers the identity of what it stored. */
function recordingCatalog() {
    const rows = new Map();
    const catalog = {
        identitySchemaAvailable: () => true,
        ...NO_SANDBOX,
        async createSession(id, opts) {
            rows.set(id, opts);
        },
        async getSession(id) {
            const row = rows.get(id);
            return { sessionId: id, sessionKind: "agent", parentSessionId: row?.parentSessionId ?? null, state: "pending", isSystem: false,
                owner: row?.owner ?? null, identityMode: row?.identityMode ?? "default",
                ...(row?.identityId ? { identityId: row.identityId, identityBinding: PIN(row.identityId) } : {}) };
        },
        async getSessionCreationConfig() { return null; },
        async getSessionIdentity(id) {
            const row = rows.get(id);
            if (!row) return null;
            return { mode: row.identityMode ?? "default", provider: row.identityMode === "user" ? OWNER.provider : null,
                subject: row.identityMode === "user" ? OWNER.subject : null, rootSessionId: id, identity: row.identityId ?? null,
                binding: row.identityId ? PIN(row.identityId) : null };
        },
        async updateSession() {},
        async recordEvents() {},
    };
    return { catalog, rows };
}
/** A catalog that records every property read; a refused input must reach none. */
function touchCatalog() {
    const touched = [];
    const catalog = new Proxy({}, { get(_t, name) { if (typeof name === "string") touched.push(name); return () => { throw new Error(`catalog.${String(name)} reached`); }; } });
    return { catalog, touched };
}
function client(catalog) {
    const c = new PilotSwarmClient({});
    c._catalog = catalog;
    return c;
}
/** A SessionManager over `catalog` with only the state the turn-start identity check reads. */
function manager(catalog) {
    const m = Object.create(SessionManager.prototype);
    Object.assign(m, { sessionCatalog: catalog, sessionIdentityModes: new Map(), sessionConfigs: new Map(), toolCallerIdentities: new Map() });
    return m;
}

test("REQ-REG-01 table 1/2/5: discovery lists exactly the registered ids; no selector binds default", async (t) => {
    fresh(t);
    for (const row of TABLE) {
        const reg = sealOf(row.ids);
        assert.deepEqual([...reg.ids()].sort(), [...row.ids].sort(), `${row.name}: ids`);
        assert.deepEqual(reg.listBindable(OWNER, LIST).identities.map((r) => r.id).sort(), [...row.ids].sort(), `${row.name}: discovery`);
        for (const id of row.ids) assert.equal(reg.get(id).providerKind, KIND[id], `${row.name}: ${id} provider kind`);
        assert.equal(reg.resolveCreate({}, OWNER, REST).id, "default", `${row.name}: omitted selector`);
        const { catalog, rows } = recordingCatalog();
        const session = await client(catalog).createSession({ owner: OWNER });
        assert.equal(rows.get(session.sessionId).identityId, "default", `${row.name}: omitted selector stores default`);
        assert.equal(sessions.resolveSessionIdentityId("default", "default", "ambient"), "default");
    }
});

test("REQ-REG-02 table 1/2/5: an explicit id round-trips create -> stored row -> resolve, with its provider kind's mode", async (t) => {
    fresh(t);
    for (const row of TABLE) {
        sealOf(row.ids);
        for (const id of row.ids) {
            const { catalog, rows } = recordingCatalog();
            if (KIND[id] === "custom") {
                // A custom provider issues no tokens through the registry in this version: listed, never created.
                assert.equal(await refusal(() => client(catalog).createSession({ owner: OWNER, identityId: id })), "IDENTITY_UNAVAILABLE", `${row.name}: ${id}`);
                assert.equal(rows.size, 0, `${row.name}: ${id} nothing written`);
                // Custom provider binding is disabled: a stored custom row resolves to nothing, even under its own provider's key.
                const ownKey = registryModule.identityProviderBindingKey(registryModule.identityRegistry().get(id));
                assert.equal(sessions.resolveSessionIdentityId(id, "default", ownKey), null, `${row.name}: a stored ${id} row resolves to nothing`);
                continue;
            }
            const session = await client(catalog).createSession({ owner: OWNER, identityId: id });
            const written = rows.get(session.sessionId);
            assert.equal(written.identityId, id, `${row.name}: ${id} is stored by its exact id`);
            const wantMode = KIND[id] === "owner-token-broker" ? "user" : undefined;
            assert.equal(written.identityMode, wantMode, `${row.name}: ${id} mode projection`);
            const stored = await catalog.getSessionIdentity(session.sessionId);
            assert.equal(sessions.resolveSessionIdentityId(stored.identity, stored.mode, stored.binding), id, `${row.name}: ${id} resolves back`);
            // A child inherits: it names no selector (START-ID R2 = A); any selector, even an equal one, refuses before it is written.
            // The parent session spawns (its owner, inside its own tree), so an owner-bound parent admits the spawn.
            const access = { owner: OWNER, sessionId: session.sessionId };
            const childOk = await client(catalog).createSession({ owner: OWNER, parentSessionId: session.sessionId, identityAccess: access });
            assert.equal(rows.get(childOk.sessionId).identityId, undefined, `${row.name}: ${id} child writes no own binding`);
            for (const named of row.ids) {
                const before = rows.size;
                assert.equal(await refusal(() => client(catalog).createSession({ owner: OWNER, parentSessionId: session.sessionId, identityId: named, identityAccess: access })),
                    "IDENTITY_SELECTOR_INVALID", `${row.name}: ${id} child cannot name ${named}`);
                assert.equal(rows.size, before, "nothing written");
            }
        }
    }
});

test("REQ-REG-03 a literal \"user\" selector binds only where user is registered; PilotSwarm never adds it", async (t) => {
    fresh(t);
    for (const ids of [["default"], ["default", "reader"], ["default", "reader", "writer", "x"]]) {
        const reg = sealOf(ids);
        assert.equal(reg.get("user"), null, `${ids}: no user`);
        assert.equal(code(() => reg.resolveCreate({ identityId: "user" }, OWNER, REST)), "IDENTITY_NOT_BINDABLE", `${ids}: user id`);
        assert.equal(code(() => reg.resolveCreate({ identityMode: "user" }, OWNER, REST)), "IDENTITY_NOT_BINDABLE", `${ids}: user mode`);
        const { catalog, touched } = touchCatalog();
        assert.equal(await refusal(() => client(catalog).createSession({ owner: OWNER, identityId: "user" })), "IDENTITY_NOT_BINDABLE");
        assert.deepEqual(touched, [], `${ids}: refused before the catalog`);
        assert.equal(sessions.resolveSessionIdentityId("user", "user", "owner-token-broker"), null, `${ids}: a stored user row resolves to nothing`);
        assert.equal(sdk.identitySessionsEnabled({}), false, `${ids}: owner-bound is off`);
    }
    for (const ids of [["default", "user"], ["default", "reader", "writer", "user", "x"]]) {
        const reg = sealOf(ids);
        assert.equal(reg.resolveCreate({ identityId: "user" }, OWNER, REST).id, "user", `${ids}: registered user binds`);
        assert.equal(reg.resolveCreate({ identityMode: "user" }, OWNER, REST).id, "user", `${ids}: compatibility mode`);
        assert.equal(code(() => reg.resolveCreate({ identityId: "user" }, null, REST)), "IDENTITY_NOT_BINDABLE", "its canBind still applies");
        assert.equal(sdk.identitySessionsEnabled({}), true);
    }
});

test("REQ-REG-04 PilotSwarm exports no transitional user registration; the implicit registry is { default } with no setting rule", (t) => {
    fresh(t);
    assert.equal("registerUserIdentity" in sdk, false, "registerUserIdentity is not exported from the SDK");
    assert.equal("registerUserIdentity" in registryModule, false, "nor from the registry module");
    assert.equal("TRANSITIONAL_USER_IDENTITY_ID" in registryModule, false);
    const saved = process.env.PILOTSWARM_USER_SESSION_INTERACTION;
    t.after(() => { if (saved === undefined) delete process.env.PILOTSWARM_USER_SESSION_INTERACTION; else process.env.PILOTSWARM_USER_SESSION_INTERACTION = saved; });
    // The retired interaction setting no longer exists: any value stops the seal by name (ASME-DELEAK Q5).
    for (const setting of ["open", "isolated"]) {
        process.env.PILOTSWARM_USER_SESSION_INTERACTION = setting;
        resetIdentityRegistryForTests();
        assert.throws(() => sealIdentityRegistry(), (e) => e.code === "USER_SESSION_SETTINGS_RETIRED"
            && e.message.includes("PILOTSWARM_USER_SESSION_INTERACTION") && !e.message.includes(`=${setting}`), setting);
    }
    delete process.env.PILOTSWARM_USER_SESSION_INTERACTION;
    for (const setting of ["unset"]) {
        resetIdentityRegistryForTests();
        const reg = sealIdentityRegistry();
        assert.deepEqual(reg.ids(), ["default"], setting);
        assert.equal(reg.interactionMode, "none", `${setting}: the implicit registry has no transitional rule`);
        const party = (sid) => ({ identity: "default", rootSessionId: sid, principal: null, sessionId: sid });
        assert.deepEqual(reg.interaction(party("a"), party("a"), "send"), { allow: true }, `${setting}: same tree`);
        assert.deepEqual(reg.interaction(party("a"), party("b"), "send"), { allow: true }, `${setting}: default -> default crosses`);
    }
});

test("REQ-REG-05 bad, unknown, duplicate and disagreeing selectors refuse before any effect", async (t) => {
    fresh(t);
    sealOf(["default", "reader", "writer", "user", "x"]);
    const cases = [
        [{ identityId: ["reader"] }, "IDENTITY_SELECTOR_INVALID"],
        [{ identityId: 5 }, "IDENTITY_SELECTOR_INVALID"],
        [{ identityId: "" }, "IDENTITY_SELECTOR_INVALID"],
        [{ identityId: "Reader!" }, "IDENTITY_SELECTOR_INVALID"],
        [{ identityMode: "managed" }, "IDENTITY_SELECTOR_INVALID"],
        [{ identityId: "nope" }, "IDENTITY_NOT_BINDABLE"],
        [{ identityId: "reader", identityMode: "default" }, "IDENTITY_SELECTOR_CONFLICT"],
        [{ identityId: "writer", identityMode: "default" }, "IDENTITY_SELECTOR_CONFLICT"],
        [{ identityId: "default", identityMode: "user" }, "IDENTITY_SELECTOR_CONFLICT"],
    ];
    const reg = registryModule.identityRegistry();
    for (const [selection, want] of cases) {
        assert.equal(code(() => reg.resolveCreate(selection, OWNER, REST)), want, JSON.stringify(selection));
        if (selection.identityMode === "user") continue; // the client checks the owner-bound root first (it reads the platform)
        const { catalog, touched } = touchCatalog();
        // START-ID: the client refuses the retired identityMode by presence first; the registry's internal resolve is unchanged.
        const wantClient = Object.hasOwn(selection, "identityMode") ? "IDENTITY_SELECTOR_INVALID" : want;
        assert.equal(await refusal(() => client(catalog).createSession({ owner: OWNER, ...selection })), wantClient, `client ${JSON.stringify(selection)}`);
        assert.deepEqual(touched, [], `client ${JSON.stringify(selection)}: no catalog read or write`);
    }
    // The same id agreeing with its mode is not a conflict.
    assert.equal(reg.resolveCreate({ identityId: "default", identityMode: "default" }, OWNER, REST).id, "default");
    assert.equal(reg.resolveCreate({ identityId: "user", identityMode: "user" }, OWNER, REST).id, "user");
    // A duplicate registration never serves: the registration throws and so does the seal.
    resetIdentityRegistryForTests();
    registerIdentity(REGISTRATIONS.default);
    assert.equal(code(() => registerIdentity({ ...REGISTRATIONS.reader, id: "default" })), "IDENTITY_REGISTRY_INVALID");
    declareNoInteractionPolicy();
    assert.equal(code(() => sealIdentityRegistry()), "IDENTITY_REGISTRY_INVALID");
});

test("REQ-REG-06 rejects removed or mode-incompatible identity ids: the stored row resolves to nothing", (t) => {
    fresh(t);
    sealOf(["default", "reader", "writer", "user", "x"]);
    const rows = { reader: "default", writer: "default", user: "user", x: "default" };
    // A built-in provider's identity resolves by its name and its own provider's pin; a custom provider's never binds,
    // even under its own key.
    for (const [id, mode] of Object.entries(rows)) {
        const want = PIN(id) ? id : null;
        const pin = PIN(id) ?? registryModule.identityProviderBindingKey(registryModule.identityRegistry().get(id));
        assert.equal(sessions.resolveSessionIdentityId(id, mode, pin), want, `${id} ${want ? "resolves" : "does not resolve"} while registered`);
    }
    sealOf(["default", "reader", "user"]);
    assert.equal(sessions.resolveSessionIdentityId("writer", "default"), null, "removed writer");
    assert.equal(sessions.resolveSessionIdentityId("x", "default"), null, "removed x");
    sealOf(["default", "reader", "writer", "user", "x"], {
        reader: { provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } },
        user: { provider: ambientProvider(), policy: { sharing: "allowed" } },
    });
    assert.equal(sessions.resolveSessionIdentityId("reader", "default", "ambient"), null, "reader rebound ambient -> owner-token broker");
    assert.equal(sessions.resolveSessionIdentityId("user", "user", "owner-token-broker"), null, "user rebound owner-token broker -> ambient");
});

test("REQ-REG-07 turn start resolves the stored id of every session: rejects removed or mode-incompatible identity ids of default-mode sessions", async (t) => {
    fresh(t);
    sealOf(["default", "reader", "user"]);
    // The pin each row stored at creation: its identity's built-in provider key under the registry it was created in.
    const row = (identity, binding = PIN(identity)) => ({ mode: "default", provider: null, subject: null, rootSessionId: "s1", identity, binding });
    let reads = 0;
    const at = (answer) => manager({ identitySchemaAvailable: () => true, getSessionIdentity: async () => { reads += 1; return answer; } });
    assert.equal(await at(row("default"))._identityRestrictedSession("s1"), false, "default runs unrestricted");
    assert.equal(await at(row("reader"))._identityRestrictedSession("s1"), false, "a registered reader runs unrestricted");
    await assert.rejects(at(row(null, "legacy:ambient"))._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" },
        "a legacy row without a name resolves to nothing: refused");
    await assert.rejects(at(row("writer"))._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "writer was removed");
    await assert.rejects(at(row("x"))._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "x was removed");
    sealOf(["default", "reader", "user"], { reader: { provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } } });
    await assert.rejects(at(row("reader"))._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" },
        "reader is now owner-bound: its default-mode row is refused, never run as the new binding");
    // A cached default mode does not skip the check.
    const cached = at(row("writer"));
    cached.sessionIdentityModes.set("s1", "default");
    await assert.rejects(cached._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "cached mode, removed id");
    // A failed lookup refuses (fail closed) rather than running as default.
    const failing = manager({ identitySchemaAvailable: () => true, getSessionIdentity: async () => { throw new Error("db down"); } });
    failing.sessionIdentityModes.set("s1", "default");
    await assert.rejects(failing._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "lookup failed");
    assert.ok(reads > 0);
});
