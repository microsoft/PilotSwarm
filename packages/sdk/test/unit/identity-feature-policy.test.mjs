/**
 * Per-identity feature policy (ASME-DELEAK 3c): what a session may use is declared in its identity's registration
 * (registerIdentity policy.features), not by process-wide settings. The PILOTSWARM_USER_SESSION_* settings and the
 * userSessionSettings option are retired and stop startup by name. A session's identity is resolved only by its stored
 * exact name and provider pin; an identity that does not resolve gets the most restrictive policy.
 *
 * Run: node --test test/unit/identity-feature-policy.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, registerInteractionPolicy, declareNoInteractionPolicy, ambientProvider, ownerTokenBrokerProvider,
    resetIdentityRegistryForTests, sealIdentityRegistry, identityRegistry,
} from "../../dist/identity-registry.js";
import * as sdk from "../../dist/index.js";
import { createCanvasOperations } from "../../dist/canvas-operations.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { workflowStepKindRefusal, requireWorkflowStepKinds, deploymentStepKindPolicy } from "../../dist/workflow/step-kind-policy.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

const RETIRED = [
    "PILOTSWARM_USER_SESSION_INTERACTION", "PILOTSWARM_USER_SESSION_WORKFLOWS", "PILOTSWARM_USER_SESSION_CANVAS",
    "PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS", "PILOTSWARM_USER_SESSION_CANVAS_KV", "PILOTSWARM_USER_SESSION_CANVAS_APPS",
    "PILOTSWARM_USER_SESSION_FACTS",
];
const PRINT_MARKER = "marker-not-printed-7f3a";
const AS_ME_FEATURES = { canvasKv: false, canvasApps: false, facts: "off" };
const REGULAR = { workflows: true, canvas: true, canvasScripts: false, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on" };
// An owner-bound identity that declares nothing: page actions, like scripts, need an explicit true.
const OWNER_BOUND = { ...REGULAR, canvasActions: false };
const NOTHING = { workflows: false, canvas: false, canvasScripts: false, canvasActions: false, canvasKv: false, canvasApps: false, facts: "off" };
const ownerOnly = (principal) => typeof principal?.subject === "string" && principal.subject !== "";

/** cluster (ambient default), as-me (owner-bound, declares the restrictions) and helper (owner-bound, declares nothing). */
function registerTwoOwnerBound({ asMe = AS_ME_FEATURES, helper } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: ownerOnly, ...(asMe ? { features: asMe } : {}) } });
    registerIdentity({ id: "helper", label: "Helper", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: ownerOnly, ...(helper ? { features: helper } : {}) } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}

function withEnv(t, vars) {
    const saved = {};
    for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
    t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

function restore(t) {
    t.after(() => useRunAsMeRegistry(false));
}

const row = (identity, binding, extra = {}) => ({ mode: "user", provider: "dev", subject: "alice", rootSessionId: "r1", identity, binding, ...extra });

// ── Registration ─────────────────────────────────────────────

test("canvasActions: off for an owner-bound identity unless declared true, on for any other, and per exact identity", (t) => {
    restore(t);
    const registry = registerTwoOwnerBound({ helper: { canvasActions: true } });
    assert.deepEqual(["cluster", "as-me", "helper"].map((id) => registry.get(id).features.canvasActions), [true, false, true]);
    resetIdentityRegistryForTests();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed", features: { canvasActions: false } } });
    declareNoInteractionPolicy();
    assert.throws(() => sealIdentityRegistry(), /cannot restrict canvasActions/, "a restriction that would not be enforced is refused, not ignored");
});

test("F01 a registered identity's features: its declaration over the regular-session defaults; canvas scripts need an explicit true", (t) => {
    restore(t);
    const registry = registerTwoOwnerBound();
    assert.deepEqual({ ...registry.get("as-me").features }, { ...OWNER_BOUND, ...AS_ME_FEATURES });
    assert.deepEqual({ ...registry.get("helper").features }, OWNER_BOUND, "no declaration: regular-session behaviour, scripts off");
    assert.deepEqual({ ...registry.get("cluster").features }, REGULAR, "a registered default declares no scripts either");
    assert.ok(Object.isFrozen(registry.get("as-me").features));
    assert.deepEqual({ ...sdk.DEFAULT_IDENTITY_FEATURES }, REGULAR);
    assert.deepEqual({ ...sdk.RESTRICTIVE_IDENTITY_FEATURES }, NOTHING);
    registerTwoOwnerBound({ helper: { canvasScripts: true } });
    assert.equal(identityRegistry().get("helper").features.canvasScripts, true, "an explicit true runs scripts");
    assert.equal(identityRegistry().get("as-me").features.canvasScripts, false);
});

test("F02 the implicit { default } keeps today's regular sessions, scripts included, and its configuration fingerprint", (t) => {
    restore(t);
    resetIdentityRegistryForTests();
    const registry = sealIdentityRegistry();
    assert.deepEqual({ ...registry.get("default").features }, { ...REGULAR, canvasScripts: true });
    assert.equal(registry.get("default").policy.features, undefined, "not part of its policy data");
    assert.equal(registry.fingerprint, IMPLICIT_FINGERPRINT, "the implicit registry's fingerprint is unchanged");
});

test("F03 a malformed feature declaration stops the registration (IDENTITY_REGISTRY_INVALID)", (t) => {
    restore(t);
    const bad = [
        "yes", [], null, { scripts: true }, { canvasKv: "false" }, { canvasApps: 0 }, { facts: true }, { facts: "tree" },
        { workflows: "true" }, { canvas: null },
    ];
    for (const features of bad) {
        resetIdentityRegistryForTests();
        assert.throws(() => registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(),
            policy: { ownerBound: true, sharing: "private", features } }), { code: "IDENTITY_REGISTRY_INVALID" }, JSON.stringify(features));
    }
});

test("F04 a restriction declared on an identity that is not owner-bound is refused at seal; a permissive one is allowed", (t) => {
    restore(t);
    for (const features of [{ facts: "off" }, { canvasKv: false }, { canvasApps: false }, { workflows: false }, { canvas: false }, { canvasScripts: false }]) {
        resetIdentityRegistryForTests();
        registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed", features } });
        declareNoInteractionPolicy();
        assert.throws(() => sealIdentityRegistry(), (e) => e.code === "IDENTITY_REGISTRY_INVALID" && /not owner-bound/.test(e.message), JSON.stringify(features));
    }
    resetIdentityRegistryForTests();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true,
        policy: { sharing: "allowed", features: { canvasScripts: true, facts: "on", canvasKv: true } } });
    declareNoInteractionPolicy();
    assert.equal(sealIdentityRegistry().get("cluster").features.canvasScripts, true);
});

// ── Resolution ───────────────────────────────────────────────

test("F05 a session's features come from its exact name under its provider pin; anything unresolved is the most restrictive policy", (t) => {
    restore(t);
    registerTwoOwnerBound();
    assert.deepEqual({ ...sdk.sessionIdentityFeatures(row("as-me", "owner-token-broker")) }, { ...OWNER_BOUND, ...AS_ME_FEATURES });
    assert.deepEqual({ ...sdk.sessionIdentityFeatures(row("helper", "owner-token-broker")) }, OWNER_BOUND);
    assert.deepEqual({ ...sdk.sessionIdentityFeatures({ mode: "default", identity: "cluster", binding: "ambient" }) }, REGULAR);
    const unresolved = [
        row("as-me", "ambient"), row("as-me", "legacy:owner-token-broker"), row("as-me", null), row("as-me", undefined),
        row("nobody", "owner-token-broker"), row(null, "owner-token-broker"), row("@legacy-user", "owner-token-broker"),
        { mode: "user" }, { mode: "default" }, null, undefined, "as-me",
        // The mode never decides: a user-mode row naming the ambient default under the broker's pin binds nothing.
        row("cluster", "owner-token-broker"),
        Object.defineProperty({ binding: "owner-token-broker" }, "identity", { get() { throw new Error("boom"); } }),
    ];
    for (const stored of unresolved) assert.deepEqual({ ...sdk.sessionIdentityFeatures(stored) }, NOTHING, String(JSON.stringify(stored)));
    assert.deepEqual({ ...sdk.registeredIdentityFeatures("as-me") }, { ...OWNER_BOUND, ...AS_ME_FEATURES });
    assert.deepEqual({ ...sdk.registeredIdentityFeatures("ghost") }, NOTHING);
});

test("F06 a catalog read gives the bound identity's features; a missing lookup or a failed read is the most restrictive policy", async (t) => {
    restore(t);
    registerTwoOwnerBound();
    const catalog = { getSessionIdentity: async (id) => (id === "a" ? row("as-me", "owner-token-broker") : id === "h" ? row("helper", "owner-token-broker") : null) };
    assert.equal((await sdk.catalogSessionFeatures(catalog, "a")).facts, "off");
    assert.equal((await sdk.catalogSessionFeatures(catalog, "h")).facts, "on");
    assert.deepEqual({ ...await sdk.catalogSessionFeatures(catalog, "x") }, NOTHING);
    assert.deepEqual({ ...await sdk.catalogSessionFeatures({}, "a") }, NOTHING);
    assert.deepEqual({ ...await sdk.catalogSessionFeatures({ getSessionIdentity: async () => { throw new Error("down"); } }, "a") }, NOTHING);
    assert.deepEqual({ ...await sdk.catalogSessionFeatures(catalog, "") }, NOTHING);
});

test("F07 deployment-level views: owner-bound identities combined most-restrictively; script identities only by explicit true", (t) => {
    restore(t);
    registerTwoOwnerBound({ helper: { canvasScripts: true } });
    assert.deepEqual({ ...sdk.ownerBoundIdentitiesFeatures() }, { ...OWNER_BOUND, ...AS_ME_FEATURES });
    assert.deepEqual(sdk.canvasScriptIdentityIds(), ["helper"]);
    resetIdentityRegistryForTests();
    sealIdentityRegistry();
    assert.deepEqual({ ...sdk.ownerBoundIdentitiesFeatures() }, NOTHING, "no owner-bound identity: nothing runs as you");
    assert.deepEqual(sdk.canvasScriptIdentityIds(), ["default"], "the implicit default keeps its scripts");
});

// ── Retired settings ─────────────────────────────────────────

test("F08 every retired PILOTSWARM_USER_SESSION_* key refuses startup by name, whatever its value, and never prints the value", (t) => {
    restore(t);
    for (const name of [...RETIRED, "PILOTSWARM_USER_SESSION_FUTURE"]) {
        for (const value of ["", "false", "off", "true", PRINT_MARKER]) {
            assert.throws(() => sdk.assertNoUserSessionSettings({ [name]: value }), (e) => e.code === "USER_SESSION_SETTINGS_RETIRED"
                && e.message.startsWith("USER_SESSION_SETTINGS_RETIRED:") && e.message.includes(name)
                && !e.message.includes(PRINT_MARKER) && /policy\.features/.test(e.message), `${name}=${JSON.stringify(value)}`);
        }
    }
    const all = Object.fromEntries(RETIRED.map((name) => [name, PRINT_MARKER]));
    assert.throws(() => sdk.assertNoUserSessionSettings(all), (e) => RETIRED.every((name) => e.message.includes(name)) && !e.message.includes(PRINT_MARKER));
    sdk.assertNoUserSessionSettings({ PILOTSWARM_USER_SESSIONS: "x", PILOTSWARM_IDENTITY_SESSIONS: "1" });
    sdk.assertNoUserSessionSettings({});
    for (const option of [{ facts: "on" }, {}, null, false]) {
        assert.throws(() => sdk.assertNoUserSessionSettings({}, { userSessionSettings: option }),
            (e) => e.code === "USER_SESSION_SETTINGS_RETIRED" && /userSessionSettings option/.test(e.message), JSON.stringify(option));
    }
    sdk.assertNoUserSessionSettings({}, { userSessionSettings: undefined });
    for (const gone of ["parseUserSessionSettings", "configureUserSessionSettings", "userSessionSettings", "DEFAULT_USER_SESSION_SETTINGS"]) {
        assert.equal(sdk[gone], undefined, `${gone} is no longer exported`);
    }
});

test("F09 the registry, the seal and the worker refuse a retired key, also mixed with per-identity declarations", (t) => {
    restore(t);
    withEnv(t, { PILOTSWARM_USER_SESSION_CANVAS_KV: PRINT_MARKER });
    resetIdentityRegistryForTests();
    const refused = (e) => e.code === "USER_SESSION_SETTINGS_RETIRED" && e.message.includes("PILOTSWARM_USER_SESSION_CANVAS_KV") && !e.message.includes(PRINT_MARKER);
    assert.throws(() => registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", features: AS_ME_FEATURES } }), refused, "before registration");
    assert.throws(() => sealIdentityRegistry(), refused, "a reader that seals (MCP server, SDK client)");
    assert.throws(() => new sdk.PilotSwarmWorker({ store: "postgres://127.0.0.1:1/none" }), refused, "the worker");
    delete process.env.PILOTSWARM_USER_SESSION_CANVAS_KV;
    assert.throws(() => new sdk.PilotSwarmWorker({ store: "postgres://127.0.0.1:1/none", userSessionSettings: { canvasKv: "false" } }),
        (e) => e.code === "USER_SESSION_SETTINGS_RETIRED" && /userSessionSettings option/.test(e.message) && !e.message.includes("false"));
    registerTwoOwnerBound();
    assert.equal(identityRegistry().get("as-me").features.canvasKv, false, "with the key gone, the declaration starts");
});

// ── Consumers, per identity ──────────────────────────────────

function canvasWorld(features) {
    registerTwoOwnerBound(features);
    const rows = { a: row("as-me", "owner-token-broker", { rootSessionId: "a" }), h: row("helper", "owner-token-broker", { rootSessionId: "h" }),
        u: row("as-me", "legacy:owner-token-broker", { rootSessionId: "u" }) };
    const kvCalls = [];
    const catalog = {
        getSession: async (id) => (rows[id] ? { sessionId: id, parentSessionId: null } : null),
        getSessionIdentity: async (id) => rows[id] ?? null,
        canvasKvWrite: async (...args) => { kvCalls.push(args); return { rev: 1 }; },
        canvasKvRead: async () => null,
        canvasKvList: async () => ({ items: [] }),
        listEvents: async () => [],
        getSessionEvents: async () => [],
    };
    const ops = (writer) => createCanvasOperations({ catalog, artifactStore: null, factStore: null, writerSessionId: writer, workerNodeId: "w", agentIdentity: null });
    return { ops, kvCalls };
}

test("F10 canvas KV and canvas apps follow the writer's own identity: As Me refused, a second owner-bound identity not, unresolved refused", async (t) => {
    restore(t);
    const world = canvasWorld();
    for (const [writer, refused] of [["a", true], ["h", false], ["u", true]]) {
        const kv = await world.ops(writer).canvasKv({ op: "get", key: "k" });
        assert.equal(kv?.code === "IDENTITY_TOOL_NOT_SUPPORTED", refused, `canvas_kv ${writer}: ${JSON.stringify(kv)}`);
        const app = await world.ops(writer).publishCanvasApp({ name: "x", description: "y" });
        assert.equal(app?.code === "IDENTITY_TOOL_NOT_SUPPORTED", refused, `publish_canvas_app ${writer}: ${JSON.stringify(app)}`);
    }
    assert.equal(world.kvCalls.length, 0, "nothing was written");
});

test("F11 facts calls follow the caller's own identity: As Me refused, a second owner-bound identity allowed", async (t) => {
    restore(t);
    registerTwoOwnerBound();
    const rows = { a: row("as-me", "owner-token-broker", { rootSessionId: "a" }), h: row("helper", "owner-token-broker", { rootSessionId: "h" }),
        u: row("helper", "legacy:owner-token-broker", { rootSessionId: "u" }) };
    const facts = (sid) => [{ key: "k", value: 1, sessionId: sid, scopeKey: `session:${sid}:k`, score: 1 }];
    const catalog = {
        getSessionIdentity: async (id) => rows[id] ?? null,
        getSessionIdentities: async (ids) => new Map(ids.filter((id) => rows[id]).map((id) => [id, rows[id]])),
    };
    for (const [sid, refused] of [["a", true], ["h", false], ["u", true]]) {
        const store = { capabilities: { search: true, embedder: false }, searchFacts: async () => ({ count: 1, mode: "lexical", facts: facts(sid) }) };
        const search = createFactTools({ factStore: store, enhancedFactStore: store, catalog, agentIdentity: "x" }).find((tool) => tool.name === "facts_search");
        const result = await search.handler({ query: "k", mode: "lexical" }, { sessionId: sid });
        assert.equal(result?.code === "IDENTITY_SESSION_DENIED", refused, `${sid}: ${JSON.stringify(result)}`);
    }
});

test("F12 Workflows follow the session's own identity: declared off refuses with the feature named, the other identity runs", async (t) => {
    restore(t);
    registerTwoOwnerBound({ asMe: { ...AS_ME_FEATURES, workflows: false } });
    const rows = { a: row("as-me", "owner-token-broker"), h: row("helper", "owner-token-broker"), u: row("as-me", "legacy:owner-token-broker"),
        c: { mode: "default", identity: "cluster", binding: "ambient", provider: null, subject: null, rootSessionId: "c" } };
    const catalog = { getSessionIdentity: async (id) => rows[id] ?? null };
    const policy = deploymentStepKindPolicy(undefined);
    const off = await workflowStepKindRefusal(policy, catalog, "a", "agent", ["s1"]);
    assert.equal(off?.setting, "the identity's policy.features.workflows");
    assert.match(off.text, /does not declare Workflows/);
    assert.equal(await workflowStepKindRefusal(policy, catalog, "h", "agent", ["s1"]), null);
    assert.equal(await workflowStepKindRefusal(policy, catalog, "c", "agent", ["s1"]), null, "a regular session is not gated");
    const ir = { nodes: { s1: { id: "s1", type: "agent" } } };
    await assert.rejects(requireWorkflowStepKinds({ stepKinds: policy, catalog }, ir, "a", "save"),
        (e) => e.code === "WORKFLOW_STEP_KIND_NOT_ALLOWED" && e.details?.setting === "the identity's policy.features.workflows");
    await requireWorkflowStepKinds({ stepKinds: policy, catalog }, ir, "h", "save");
    await requireWorkflowStepKinds({ stepKinds: policy, catalog }, ir, "c", "save");
    assert.equal(policy.userSessionWorkflows, undefined, "no deployment-wide Workflows switch");
});

// Measured at the base (PilotSwarm 28bad9a7e) with nothing registered.
const IMPLICIT_FINGERPRINT = "77d028e70b134e71f31d62c7c2535e1b3309b69b234a0f0385c7b6b1adadbd10";
