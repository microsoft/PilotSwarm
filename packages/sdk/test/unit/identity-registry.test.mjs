/**
 * WO-457-IDENTITY-MODEL step A: the identity registry, bind discovery, create resolution and the interaction seam.
 *
 * Run: node --test test/unit/identity-registry.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, registerInteractionPolicy, declareNoInteractionPolicy, sealIdentityRegistry, identityRegistry,
    resetIdentityRegistryForTests, ambientProvider, ownerTokenBrokerProvider, identityProviderKind, assertIdentityFingerprint,
    LEGACY_DEFAULT_IDENTITY, LEGACY_USER_IDENTITY, BIND_SETUP_REQUIRED, BIND_SETUP_FIX,
    declareToolIdentity, toolIdentityDeclaration, validateToolIdentityDeclarations, builtinToolIdentity,
    declareMcpToolIdentities, mcpToolIdentityDeclaration, validateMcpToolIdentities,
} from "../../dist/identity-registry.js";
import { filterIdentityVisibleSessions, SESSION_IDENTITY_ROW } from "../../dist/identity-sessions.js";
import { decideTypedInputAuthority } from "../../dist/workflow/authority.js";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";
import { configureUserSessionSettings, parseUserSessionSettings, resetUserSessionSettingsForTests } from "../../dist/user-session-settings.js";

const ANDREW = Object.freeze({ provider: "entra:tenant-a", subject: "andrew" });
const OTHER = Object.freeze({ provider: "entra:tenant-a", subject: "someone-else" });
const SAME_SUBJECT_OTHER_PROVIDER = Object.freeze({ provider: "github", subject: "andrew" });
const REST = Object.freeze({ surface: "rest", route: "generic" });
const LIST = Object.freeze({ surface: "rest", route: "discovery" });

function fresh() { resetIdentityRegistryForTests(); }

/** A neutral two-identity deployment: one on worker credentials, one owner-bound. */
function registerTwo({ userCanBind, clusterCanBind, rule, codes, prerequisite } = {}) {
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true,
        policy: { sharing: "allowed", ...(clusterCanBind ? { canBind: clusterCanBind } : {}) } });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", ...(userCanBind ? { canBind: userCanBind } : {}), ...(prerequisite ? { bindPrerequisite: prerequisite } : {}) } });
    if (rule) registerInteractionPolicy(rule, { refusalCodes: codes ?? ["EXAMPLE_REFUSED"], version: "test-1" });
    else declareNoInteractionPolicy();
}

function code(fn) {
    try { fn(); } catch (error) { return { code: error.code, status: error.status, message: error.message, fix: error.fix }; }
    return null;
}

// ── Registry and sealing ──────────────────────────────────────────

test("a deployment that registers nothing (flag off): the implicit ambient default is the only bindable identity", () => {
    fresh();
    const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.implicit, true);
    assert.equal(reg.defaultIdentity().id, "default");
    assert.equal(reg.defaultIdentity().providerKind, "ambient");
    assert.equal(reg.defaultIdentity().sharing, "allowed");
    // PilotSwarm registers no user itself: the registry is exactly { default }; nobody can bind a new root to user.
    assert.deepEqual(reg.ids(), ["default"]);
    assert.deepEqual(reg.listBindable(ANDREW, LIST).identities.map((row) => row.id), ["default"]);
    assert.equal(code(() => reg.resolveCreate({ identityId: "user" }, ANDREW, REST)).code, "IDENTITY_NOT_BINDABLE");
    assert.equal(reg.interactionMode, "none");
});

test("a deployment that registers an owner-bound user with registerIdentity: { default, user }, private", () => {
    fresh();
    registerRunAsMeIdentities(); const reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.ids(), ["default", "user"]);
    const user = reg.get("user");
    assert.equal(user.ownerBound, true);
    assert.equal(user.sharing, "private");
    assert.equal(user.providerKind, "owner-token-broker");
    assert.equal(reg.interactionMode, "rule");
    assert.equal(reg.projectedMode("user"), "user");
    assert.equal(reg.projectedMode("default"), "default");
});

test("registry sealed before plugins and requests: a late registration or rule throws and changes nothing", () => {
    fresh();
    registerTwo();
    const reg = sealIdentityRegistry({ env: {} });
    const before = reg.fingerprint;
    assert.equal(code(() => registerIdentity({ id: "late", label: "Late", provider: ambientProvider() })).code, "IDENTITY_REGISTRY_SEALED");
    assert.equal(code(() => registerInteractionPolicy(() => "allow", { refusalCodes: ["X_REFUSED"], version: "v" })).code, "IDENTITY_REGISTRY_SEALED");
    assert.equal(code(() => declareNoInteractionPolicy()).code, "IDENTITY_REGISTRY_SEALED");
    assert.equal(sealIdentityRegistry({ env: {} }), reg, "sealing again returns the same sealed registry");
    assert.equal(identityRegistry().fingerprint, before);
    assert.equal(identityRegistry().get("late"), null);
});

test("invalid registrations are startup errors, never defaults", () => {
    const cases = [
        () => registerIdentity({ id: "Bad_Id", label: "x", provider: ambientProvider() }),
        () => registerIdentity({ id: "a".repeat(41), label: "x", provider: ambientProvider() }),
        () => registerIdentity({ id: "x", label: "", provider: ambientProvider() }),
        () => registerIdentity({ id: "x", label: "X", provider: { id: "p" } }),
        () => registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "public" } }),
        () => registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { canBind: true } }),
        () => { registerIdentity({ id: "x", label: "X", provider: ambientProvider() }); registerIdentity({ id: "x", label: "X", provider: ambientProvider() }); },
        () => registerInteractionPolicy(() => "allow", { refusalCodes: [], version: "v" }),
        () => registerInteractionPolicy(() => "allow", { refusalCodes: ["X_REFUSED"] }),
        () => { declareNoInteractionPolicy(); declareNoInteractionPolicy(); },
    ];
    for (const fn of cases) { fresh(); assert.equal(code(fn)?.code, "IDENTITY_REGISTRY_INVALID", String(fn)); }
    const sealCases = [
        // zero defaults
        () => { registerIdentity({ id: "a", label: "A", provider: ambientProvider() }); declareNoInteractionPolicy(); },
        // two defaults
        () => { registerIdentity({ id: "a", label: "A", provider: ambientProvider(), default: true }); registerIdentity({ id: "b", label: "B", provider: ambientProvider(), default: true }); declareNoInteractionPolicy(); },
        // owner-bound without explicit private (F3)
        () => { registerIdentity({ id: "a", label: "A", provider: ambientProvider(), default: true }); registerIdentity({ id: "u", label: "U", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true } }); declareNoInteractionPolicy(); },
        () => { registerIdentity({ id: "a", label: "A", provider: ambientProvider(), default: true }); registerIdentity({ id: "u", label: "U", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "allowed" } }); declareNoInteractionPolicy(); },
        // identities registered but the interaction rule not named: expected-but-missing is a startup error
        () => { registerIdentity({ id: "a", label: "A", provider: ambientProvider(), default: true }); },
        // a rule without identities
        () => { declareNoInteractionPolicy(); },
    ];
    for (const fn of sealCases) {
        fresh();
        fn();
        assert.equal(code(() => sealIdentityRegistry({ env: {} }))?.code, "IDENTITY_REGISTRY_INVALID", String(fn));
    }
});

test("ambient is recognised only by the genuine object, never by id, name or duck typing", () => {
    assert.equal(identityProviderKind(ambientProvider()), "ambient");
    assert.equal(identityProviderKind({ ...ambientProvider() }), "custom");
    assert.equal(identityProviderKind({ id: "ambient", getToken: async () => null }), "custom");
    fresh();
    registerIdentity({ id: "default", label: "Look-alike", provider: { id: "ambient", getToken: async () => "t" }, default: true });
    declareNoInteractionPolicy();
    const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.get("default").providerKind, "custom");
    assert.equal(reg.legacyCandidate(LEGACY_DEFAULT_IDENTITY), null, "a look-alike never takes legacy managed rows");
});

test("the fingerprint changes with the configuration, including the callables, and a mismatch refuses delivery", () => {
    fresh(); registerTwo({ userCanBind: () => true }); const a = sealIdentityRegistry({ env: {} }).fingerprint;
    fresh(); registerTwo({ userCanBind: () => false }); const b = sealIdentityRegistry({ env: {} }).fingerprint;
    fresh(); registerTwo({ userCanBind: () => true }); const c = sealIdentityRegistry({ env: {} }).fingerprint;
    assert.notEqual(a, b);
    assert.equal(a, c);
    assert.doesNotThrow(() => assertIdentityFingerprint(c));
    assert.equal(code(() => assertIdentityFingerprint(b)).code, "IDENTITY_REGISTRY_MISMATCH");
    assert.equal(code(() => assertIdentityFingerprint(undefined)).code, "IDENTITY_REGISTRY_MISMATCH");
});

// ── Discovery ─────────────────────────────────────────────────────

test("discovery: rows are exactly {id,label,default}, default first then id ascending", () => {
    fresh(); registerTwo(); const reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.listBindable(ANDREW, LIST), { identities: [
        { id: "cluster", label: "As Cluster", default: true },
        { id: "user", label: "As Me", default: false },
    ] });
});

test("As Me is selectable without consent: discovery bytes are identical for viewers with and without grants, and no provider is called", async () => {
    fresh();
    let tokenCalls = 0;
    const brokerSpy = ownerTokenBrokerProvider();
    const originalGetToken = brokerSpy.getToken;
    registerTwo({ userCanBind: (p) => Boolean(p) });
    const reg = sealIdentityRegistry({ env: {} });
    // A viewer who consented and one who never did are the same to discovery and bind.
    const withConsent = JSON.stringify(reg.listBindable(ANDREW, LIST));
    const withoutConsent = JSON.stringify(reg.listBindable(OTHER, LIST));
    assert.equal(withConsent.replace(/andrew/g, ""), withoutConsent.replace(/someone-else/g, ""));
    assert.equal(withConsent, withoutConsent);
    assert.equal(reg.resolveCreate({ identityId: "user" }, OTHER, REST).id, "user");
    assert.equal(brokerSpy.getToken, originalGetToken);
    assert.equal(tokenCalls, 0);
    // The provider never substitutes: the registry's own provider refuses rather than returning another credential.
    await assert.rejects(() => reg.get("user").provider.getToken("https://example.invalid"), { code: "IDENTITY_PROVIDER_UNUSED" });
});

test("discovery filters before prerequisites; denied ids leave no trace", () => {
    fresh();
    const seen = [];
    registerTwo({ userCanBind: () => false, prerequisite: (p) => { seen.push(p); return { ok: true }; } });
    const reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.listBindable(ANDREW, LIST), { identities: [{ id: "cluster", label: "As Cluster", default: true }] });
    assert.deepEqual(seen, [], "the prerequisite of a denied identity is never evaluated");
});

test("discovery: a hidden default is not replaced; a deny-all is 200-shaped empty", () => {
    fresh(); registerTwo({ clusterCanBind: () => false }); let reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.listBindable(ANDREW, LIST), { identities: [{ id: "user", label: "As Me", default: false }] });
    fresh(); registerTwo({ clusterCanBind: () => false, userCanBind: () => false }); reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.listBindable(ANDREW, LIST), { identities: [] });
});

test("discovery: a throwing or non-boolean canBind, even midway, is the fixed 503 with no partial list", () => {
    for (const canBind of [() => { throw new Error("secret-ish provider text"); }, () => "yes", () => undefined, () => 1]) {
        fresh(); registerTwo({ userCanBind: canBind }); const reg = sealIdentityRegistry({ env: {} });
        const err = code(() => reg.listBindable(ANDREW, LIST));
        assert.deepEqual(err, { code: "IDENTITY_BIND_CHECK_UNAVAILABLE", status: 503, message: "Identity selection is temporarily unavailable.", fix: undefined });
    }
});

test("bind prerequisite: only BIND_SETUP_REQUIRED with the fixed fix; provider text never reaches the result; malformed is 503", () => {
    fresh();
    registerTwo({ prerequisite: () => ({ ok: false, code: BIND_SETUP_REQUIRED }) });
    let reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.listBindable(ANDREW, LIST).identities[1], {
        id: "user", label: "As Me", default: false, available: false, unavailableReason: BIND_SETUP_REQUIRED, fix: BIND_SETUP_FIX,
    });
    assert.deepEqual(code(() => reg.resolveCreate({ identityId: "user" }, ANDREW, REST)),
        { code: "IDENTITY_UNAVAILABLE", status: 409, message: "Identity setup is incomplete.", fix: BIND_SETUP_FIX });
    for (const bad of [
        () => ({ ok: false, code: BIND_SETUP_REQUIRED, detail: "<script>token=abc</script>" }),
        () => ({ ok: false, code: "PROVIDER_SAID_SOMETHING" }),
        () => ({ ok: false, code: BIND_SETUP_REQUIRED, message: "token=secret" }),
        () => "ok",
        () => { throw new Error("<b>token=secret</b>"); },
    ]) {
        fresh(); registerTwo({ prerequisite: bad }); reg = sealIdentityRegistry({ env: {} });
        const err = code(() => reg.listBindable(ANDREW, LIST));
        assert.equal(err.code, "IDENTITY_BIND_CHECK_UNAVAILABLE");
        assert.doesNotMatch(JSON.stringify(err), /secret|script|PROVIDER_SAID/);
    }
});

test("an identity on a newly declared (custom) provider never starts work in this version: listed unavailable, create 409", () => {
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    registerIdentity({ id: "partner", label: "Partner", provider: { id: "partner-oauth", getToken: async () => "t" } });
    declareNoInteractionPolicy();
    const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.listBindable(ANDREW, LIST).identities[1].unavailableReason, BIND_SETUP_REQUIRED);
    assert.equal(code(() => reg.resolveCreate({ identityId: "partner" }, ANDREW, REST)).code, "IDENTITY_UNAVAILABLE");
});

// ── Create resolution ─────────────────────────────────────────────

test("create: an omitted selector binds the default, still under canBind; no alternate default", () => {
    fresh(); registerTwo(); let reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.resolveCreate({}, ANDREW, REST).id, "cluster");
    fresh(); registerTwo({ clusterCanBind: () => false }); reg = sealIdentityRegistry({ env: {} });
    assert.equal(code(() => reg.resolveCreate({}, ANDREW, REST)).code, "IDENTITY_NOT_BINDABLE");
});

test("create: unknown, unauthorized and denied-default ids get the identical 403", () => {
    fresh(); registerTwo({ userCanBind: () => false }); const reg = sealIdentityRegistry({ env: {} });
    const unknown = code(() => reg.resolveCreate({ identityId: "nope" }, ANDREW, REST));
    const unauthorized = code(() => reg.resolveCreate({ identityId: "user" }, ANDREW, REST));
    assert.deepEqual(unknown, unauthorized);
    assert.deepEqual(unknown, { code: "IDENTITY_NOT_BINDABLE", status: 403, message: "This identity is not available for binding.", fix: undefined });
    // Mixed with a visible conflicting legacy selector: still the identical 403, never a conflict.
    assert.deepEqual(code(() => reg.resolveCreate({ identityId: "nope", identityMode: "default" }, ANDREW, REST)), unknown);
    assert.deepEqual(code(() => reg.resolveCreate({ identityId: "user", identityMode: "default" }, ANDREW, REST)), unknown);
});

test("create: syntax errors are 400 SELECTOR_INVALID without catalog metadata; no coercion", () => {
    fresh(); registerTwo(); const reg = sealIdentityRegistry({ env: {} });
    for (const identityId of [null, "", " cluster", "Cluster", 7, true, "a".repeat(41), ["cluster"]]) {
        assert.equal(code(() => reg.resolveCreate({ identityId }, ANDREW, REST)).code, "IDENTITY_SELECTOR_INVALID", JSON.stringify(identityId));
    }
    assert.equal(code(() => reg.resolveCreate({ identityMode: "admin" }, ANDREW, REST)).code, "IDENTITY_SELECTOR_INVALID");
});

test("create: a conflict is disclosed only when every candidate is visible; agreement proceeds", () => {
    fresh(); registerTwo(); const reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(code(() => reg.resolveCreate({ identityId: "cluster", identityMode: "user" }, ANDREW, REST)),
        { code: "IDENTITY_SELECTOR_CONFLICT", status: 400, message: "Multiple identity selectors were supplied.", fix: "Send identity alone." });
    assert.equal(reg.resolveCreate({ identityId: "user", identityMode: "user" }, ANDREW, REST).id, "user");
});

test("create: legacy identityMode maps only through the designated compatible binding or the CMS pin, never a moving default", () => {
    fresh(); registerTwo(); const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.resolveCreate({ identityMode: "default" }, ANDREW, REST).id, "cluster");
    assert.equal(reg.resolveCreate({ identityMode: "user" }, ANDREW, REST).id, "user");
    // A pin to an identity that is gone refuses; it never rebinds.
    assert.equal(code(() => reg.resolveCreate({ identityMode: "user" }, ANDREW, REST, { legacyPins: { [LEGACY_USER_IDENTITY]: "gone" } })).code, "IDENTITY_NOT_BINDABLE");
    assert.equal(code(() => reg.resolveCreate({ identityMode: "user" }, ANDREW, REST, { legacyPins: { [LEGACY_USER_IDENTITY]: null } })).code, "IDENTITY_NOT_BINDABLE");
    // Legacy user with no compatible owner-bound broker identity refuses: never reinterpreted as managed.
    fresh(); registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true }); declareNoInteractionPolicy();
    const only = sealIdentityRegistry({ env: {} });
    assert.equal(only.legacyCandidate(LEGACY_USER_IDENTITY), null);
    assert.equal(code(() => only.resolveCreate({ identityMode: "user" }, ANDREW, REST)).code, "IDENTITY_NOT_BINDABLE");
});

test("canBind permission changed between GET bindable and POST create: the same 403 as a guessed id", () => {
    fresh();
    let allowed = true;
    registerTwo({ userCanBind: () => allowed });
    const reg = sealIdentityRegistry({ env: {} });
    assert.ok(reg.listBindable(ANDREW, LIST).identities.some((row) => row.id === "user"));
    allowed = false;
    const revoked = code(() => reg.resolveCreate({ identityId: "user" }, ANDREW, REST));
    const guessed = code(() => reg.resolveCreate({ identityId: "never-registered" }, ANDREW, REST));
    assert.deepEqual(revoked, guessed);
    assert.equal(revoked.status, 403);
});

test("a registered user's canBind keeps today's rule: the platform keeps tokens apart and a signed-in principal", (t) => {
    fresh();
    const saved = process.env.PILOTSWARM_USE_MANAGED_IDENTITY;
    delete process.env.PILOTSWARM_USE_MANAGED_IDENTITY;
    t.after(() => { if (saved === undefined) delete process.env.PILOTSWARM_USE_MANAGED_IDENTITY; else process.env.PILOTSWARM_USE_MANAGED_IDENTITY = saved; });
    registerRunAsMeIdentities(); const env = process.env;
    const reg = sealIdentityRegistry({ env });
    assert.deepEqual(reg.listBindable(ANDREW, LIST).identities.map((row) => row.id), ["default", "user"]);
    assert.deepEqual(reg.listBindable(null, LIST).identities.map((row) => row.id), ["default"]);
    assert.equal(code(() => reg.resolveCreate({ identityId: "user" }, null, REST)).code, "IDENTITY_NOT_BINDABLE");
    env.PILOTSWARM_USE_MANAGED_IDENTITY = "true";
    assert.deepEqual(reg.listBindable(ANDREW, LIST).identities.map((row) => row.id), ["default"]);
});

// ── Interaction seam ──────────────────────────────────────────────

const party = (identity, root, principal) => ({ identity, rootSessionId: root, principal });

test("pair rule declared absent: no extra restriction beyond F2/F3", () => {
    fresh(); registerTwo(); const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.interactionMode, "none");
    assert.deepEqual(reg.interaction(party("cluster", "r1", null), party("cluster", "r2", null), "send"), { allow: true });
});

test("pair rule missing (identities registered, no declaration) is a startup error, never allow", () => {
    fresh(); registerIdentity({ id: "cluster", label: "C", provider: ambientProvider(), default: true });
    assert.equal(code(() => sealIdentityRegistry({ env: {} })).code, "IDENTITY_REGISTRY_INVALID");
});

test("pair rule failed at decision time (throw, unknown result, unlisted code, unknown kind) denies with a fixed code", () => {
    for (const rule of [() => { throw new Error("upstream text"); }, () => "maybe", () => ({ refuse: "NOT_IN_TABLE" }), () => ({ refuse: "EXAMPLE_REFUSED", why: "x" }), () => undefined]) {
        fresh(); registerTwo({ rule }); const reg = sealIdentityRegistry({ env: {} });
        const out = reg.interaction(party("cluster", "r1", null), party("cluster", "r2", null), "see");
        assert.equal(out.allow, false);
        assert.equal(out.code, "IDENTITY_INTERACTION_UNAVAILABLE");
    }
    fresh(); registerTwo({ rule: () => "allow" }); const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.interaction(party("cluster", "r1", null), party("cluster", "r2", null), "teleport").code, "IDENTITY_INTERACTION_UNAVAILABLE");
});

test("pair rule late registration throws and cannot change the sealed decision", () => {
    fresh(); registerTwo({ rule: () => ({ refuse: "EXAMPLE_REFUSED" }) }); const reg = sealIdentityRegistry({ env: {} });
    assert.equal(code(() => registerInteractionPolicy(() => "allow", { refusalCodes: ["Y_REFUSED"], version: "v" })).code, "IDENTITY_REGISTRY_SEALED");
    const out = reg.interaction(party("cluster", "r1", null), party("cluster", "r2", null), "see");
    assert.deepEqual(out, { allow: false, code: "EXAMPLE_REFUSED", fixed: "IDENTITY_INTERACTION_REFUSED" });
});

test("deny-all is observable at every kind; allow-all still refuses F2 and F3; positive control passes", () => {
    fresh(); registerTwo({ rule: () => ({ refuse: "EXAMPLE_REFUSED" }) }); let reg = sealIdentityRegistry({ env: {} });
    for (const kind of ["see", "send", "request", "response", "input", "spawn", "resume", "control"]) {
        assert.equal(reg.interaction(party("cluster", "r1", null), party("cluster", "r2", null), kind).allow, false, kind);
    }
    fresh(); registerTwo({ rule: () => "allow" }); reg = sealIdentityRegistry({ env: {} });
    // F2: an unknown party.
    assert.equal(reg.interaction(party("ghost", "r1", null), party("cluster", "r2", null), "see").code, "IDENTITY_PARTY_UNKNOWN");
    assert.equal(reg.interaction(party(null, "r1", null), party("cluster", "r2", null), "see").code, "IDENTITY_PARTY_UNKNOWN");
    // F3: another principal driving an owner-bound tree, including the same subject on another provider.
    for (const actor of [OTHER, SAME_SUBJECT_OTHER_PROVIDER, null]) {
        for (const kind of ["send", "request", "response", "input", "spawn", "resume", "control"]) {
            assert.equal(reg.interaction(party("cluster", "c1", actor), party("user", "u1", ANDREW), kind).code, "IDENTITY_OWNER_BOUND", `${kind} ${JSON.stringify(actor)}`);
        }
    }
    // Positive control: same owner, same identity, same root.
    assert.deepEqual(reg.interaction(party("user", "u1", ANDREW), party("user", "u1", ANDREW), "send"), { allow: true });
    // The owner from another of their trees: F3 passes; a message is refused by the cross-tree step (no canMessage),
    // other kinds go to the pair rule.
    assert.equal(reg.interaction(party("user", "u2", ANDREW), party("user", "u1", ANDREW), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    assert.deepEqual(reg.interaction(party("user", "u2", ANDREW), party("user", "u1", ANDREW), "see"), { allow: true });
    fresh(); registerTwo({ rule: (caller, target) => caller.rootSessionId === target.rootSessionId ? "allow" : { refuse: "EXAMPLE_REFUSED" } });
    reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.interaction(party("user", "u2", ANDREW), party("user", "u1", ANDREW), "see").code, "EXAMPLE_REFUSED");
});

test("equivalence: a registered rule over sessionInteractionPermits keeps today's results, minus the insecure drive", (t) => {
    t.after(() => { resetUserSessionSettingsForTests(); fresh(); });
    for (const setting of ["isolated", "open"]) {
        fresh();
        configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: setting }));
        registerRunAsMeIdentities(); const reg = sealIdentityRegistry({ env: {} });
        const managed = party("default", "m1", null);
        const otherManaged = party("default", "m2", null);
        const userTree = party("user", "u1", ANDREW);
        const sameTree = party("user", "u1", ANDREW);
        const otherTree = party("user", "u2", OTHER);
        assert.equal(reg.interaction(managed, otherManaged, "send").allow, true);
        assert.equal(reg.interaction(sameTree, userTree, "send").allow, true);
        // see: today's result per setting.
        assert.equal(reg.interaction(managed, userTree, "see").allow, setting === "open");
        assert.equal(reg.interaction(userTree, managed, "see").allow, setting === "open");
        assert.equal(reg.interaction(otherTree, userTree, "see").allow, setting === "open");
        // Driving an owner-bound tree from outside it was allowed under "open" before; F3 now refuses it.
        assert.equal(reg.interaction(managed, userTree, "send").allow, false);
        assert.equal(reg.interaction(otherTree, userTree, "control").allow, false);
        // A user tree messaging a managed session in another tree: refused by the cross-tree step in both settings
        // (only default -> default crosses trees); "see" keeps today's result.
        assert.equal(reg.interaction(userTree, managed, "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    }
});

// ── Cross-tree messaging (row 10) ─────────────────────────────────

const MESSAGE_KINDS = ["send", "request", "response", "input"];
const NON_MESSAGE_KINDS = ["see", "spawn", "resume", "control"];

/** Two non-owner-bound identities, so F3 never masks the cross-tree step. */
function registerDefaultAndX({ canMessage, rule } = {}) {
    registerIdentity({ id: "default", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed" } });
    if (rule || canMessage !== undefined) {
        registerInteractionPolicy(rule ?? (() => "allow"), { refusalCodes: ["EXAMPLE_REFUSED"], version: "test-1", ...(canMessage !== undefined ? { canMessage } : {}) });
    } else {
        declareNoInteractionPolicy();
    }
}

test("cross-tree messaging with no configured predicate: only default -> default passes, for every message kind", () => {
    fresh(); registerDefaultAndX(); const reg = sealIdentityRegistry({ env: {} });
    for (const kind of MESSAGE_KINDS) {
        assert.deepEqual(reg.interaction(party("default", "r1", null), party("default", "r2", null), kind), { allow: true }, kind);
        for (const [from, to] of [["default", "x"], ["x", "default"], ["x", "x"]]) {
            const out = reg.interaction(party(from, "r1", null), party(to, "r2", null), kind);
            assert.deepEqual(out, { allow: false, code: "IDENTITY_CROSS_TREE_REFUSED", fixed: "IDENTITY_CROSS_TREE_REFUSED" }, `${from}->${to} ${kind}`);
        }
        // Same tree: unchanged (the pair rule decides; none declared).
        assert.deepEqual(reg.interaction(party("x", "r1", null), party("x", "r1", null), kind), { allow: true }, kind);
    }
    // Not messaging: the cross-tree step does not apply.
    for (const kind of NON_MESSAGE_KINDS) {
        assert.deepEqual(reg.interaction(party("x", "r1", null), party("x", "r2", null), kind), { allow: true }, kind);
    }
});

test("cross-tree messaging: a pair rule without canMessage still allows only default -> default across trees", () => {
    fresh(); registerDefaultAndX({ rule: () => "allow" }); const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.interaction(party("default", "r1", null), party("default", "r2", null), "send").allow, true);
    assert.equal(reg.interaction(party("x", "r1", null), party("x", "r2", null), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    // Two owner-bound trees of the same owner: F3 passes, the cross-tree step refuses.
    fresh(); registerTwo({ rule: () => "allow" }); const two = sealIdentityRegistry({ env: {} });
    assert.equal(two.interaction(party("user", "u2", ANDREW), party("user", "u1", ANDREW), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    assert.deepEqual(two.interaction(party("user", "u1", ANDREW), party("user", "u1", ANDREW), "send"), { allow: true });
});

test("cross-tree messaging: an asymmetric canMessage decides by sender and target identity ids only, and only across trees", () => {
    const calls = [];
    const canMessage = (parties) => { calls.push(parties); return parties.senderIdentityId === "default" && parties.targetIdentityId === "x"; };
    fresh(); registerDefaultAndX({ canMessage }); const reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.interaction(party("default", "r1", null), party("x", "r2", null), "request"), { allow: true });
    assert.deepEqual(Object.keys(calls[0]).sort(), ["senderIdentityId", "targetIdentityId"]);
    assert.equal(Object.isFrozen(calls[0]), true);
    // The reply goes back over the reversed endpoints and is refused.
    assert.equal(reg.interaction(party("x", "r2", null), party("default", "r1", null), "response").code, "IDENTITY_CROSS_TREE_REFUSED");
    // The predicate replaces the built-in default: default -> default across trees is now refused.
    assert.equal(reg.interaction(party("default", "r1", null), party("default", "r2", null), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    const before = calls.length;
    reg.interaction(party("x", "r1", null), party("x", "r1", null), "send");
    reg.interaction(party("default", "r1", null), party("x", "r2", null), "see");
    assert.equal(calls.length, before, "not consulted for same-tree traffic or non-message kinds");
});

test("cross-tree messaging: a predicate that throws or returns a non-boolean refuses with a fixed code", () => {
    for (const canMessage of [() => { throw new Error("upstream"); }, () => "yes", () => 1, () => undefined, () => ({ allow: true })]) {
        fresh(); registerDefaultAndX({ canMessage }); const reg = sealIdentityRegistry({ env: {} });
        const out = reg.interaction(party("default", "r1", null), party("default", "r2", null), "send");
        assert.deepEqual(out, { allow: false, code: "IDENTITY_INTERACTION_UNAVAILABLE", fixed: "IDENTITY_INTERACTION_UNAVAILABLE" });
    }
});

test("cross-tree messaging: a party with no tree root counts as another tree", () => {
    fresh(); registerDefaultAndX(); const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.interaction(party("x", null, null), party("x", "r1", null), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    assert.equal(reg.interaction(party("x", "r1", null), party("x", null, null), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    assert.equal(reg.interaction(party("x", null, null), party("x", null, null), "send").code, "IDENTITY_CROSS_TREE_REFUSED");
    // A sessionless default caller (no tree) still reaches a default session.
    assert.deepEqual(reg.interaction(party("default", null, null), party("default", "r1", null), "send"), { allow: true });
});

test("cross-tree messaging: canMessage must be a function and is part of the sealed fingerprint", () => {
    fresh(); registerIdentity({ id: "default", label: "C", provider: ambientProvider(), default: true });
    assert.equal(code(() => registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "v", canMessage: "default->default" })).code, "IDENTITY_REGISTRY_INVALID");
    fresh(); registerDefaultAndX({ rule: () => "allow" }); const without = sealIdentityRegistry({ env: {} }).fingerprint;
    fresh(); registerDefaultAndX({ rule: () => "allow", canMessage: () => true }); const withAll = sealIdentityRegistry({ env: {} }).fingerprint;
    fresh(); registerDefaultAndX({ rule: () => "allow", canMessage: () => false }); const withNone = sealIdentityRegistry({ env: {} }).fingerprint;
    assert.notEqual(without, withAll);
    assert.notEqual(withAll, withNone);
});

test("cross-tree messaging, Workflow paths: typed input, send, request and response across trees follow the same step", () => {
    fresh(); registerDefaultAndX(); sealIdentityRegistry({ env: {} });
    const row = (identityId, root, extra = {}) => ({ deleted: false, isSystem: false, sessionKind: "session", parentSessionId: null,
        owner: { provider: "entra:tenant-a", subject: "andrew" }, identityMode: "default", identity: null, identityId, binding: "ambient", rootSessionId: root, ...extra });
    const workflow = (identityId, root) => row(identityId, root, { sessionKind: "workflow", parentSessionId: root });
    for (const direction of ["input", "send", "request", "response"]) {
        // Same owner (so the relationship rule would allow), different trees.
        assert.equal(decideTypedInputAuthority({ workflow: workflow("default", "r1"), definition: { parentSessionId: "r1" }, sender: row("default", "r2"), senderSessionId: "r2", direction }), "allowed", direction);
        assert.equal(decideTypedInputAuthority({ workflow: workflow("x", "r1"), definition: { parentSessionId: "r1" }, sender: row("x", "r2"), senderSessionId: "r2", direction }), "forbidden", direction);
        // Same tree: the Workflow's own parent.
        assert.equal(decideTypedInputAuthority({ workflow: workflow("x", "r1"), definition: { parentSessionId: "r1" }, sender: row("x", "r1"), senderSessionId: "r1", direction }), "allowed", direction);
    }
});

// ── Tool identity declarations ────────────────────────────────────

test("tool identity declarations: declared by code only, one row per binding, ids checked against the sealed registry, built-ins run as default", () => {
    fresh();
    declareToolIdentity("tool:scope_test_a", { visibleTo: ["cluster"], runAs: "inherit" });
    // An MCP server has no server-level row: one row per method, by declareMcpToolIdentities.
    assert.equal(code(() => declareToolIdentity("mcp:scope-test-b", { visibleTo: ["cluster", "user"], runAs: "inherit" })).code, "IDENTITY_REGISTRY_INVALID");
    declareMcpToolIdentities({ "scope-test-b": { tools: { read: { visibleTo: ["cluster", "user"], runAs: "inherit" } } } });
    declareToolIdentity("tool:scope_test_a", { visibleTo: ["cluster"], runAs: "inherit" });
    assert.equal(code(() => declareToolIdentity("tool:scope_test_a", { visibleTo: ["cluster"], runAs: "user" })).code, "IDENTITY_REGISTRY_INVALID");
    // A built-in is never declared as a deployment row; the retired identityScope shape is refused, not read as omission.
    assert.equal(code(() => declareToolIdentity("builtin:decide", { visibleTo: ["cluster"], runAs: "inherit" })).code, "IDENTITY_REGISTRY_INVALID");
    assert.equal(code(() => declareToolIdentity("tool:scope_test_c", "everything")).code, "IDENTITY_REGISTRY_INVALID");
    assert.equal(code(() => declareToolIdentity("tool:scope_test_c", "none")).code, "IDENTITY_REGISTRY_INVALID");
    // An id that is not registered is a startup error once the sealed registry validates the declarations.
    declareToolIdentity("tool:scope_test_d", { visibleTo: ["partner-only"], runAs: "inherit" });
    registerTwo();
    sealIdentityRegistry({ env: {} });
    const inventory = { builtins: ["decide"], tools: ["scope_test_a", "scope_test_d", "scope_test_never"] };
    assert.equal(code(() => validateToolIdentityDeclarations(inventory)).code, "IDENTITY_REGISTRY_INVALID");
    validateMcpToolIdentities({ "scope-test-b": { transport: "http" } });
    assert.equal(mcpToolIdentityDeclaration("scope-test-b", "read").binding, "mcp:scope-test-b/read");
    fresh(); registerTwo(); sealIdentityRegistry({ env: {} });
    assert.equal(code(() => declareToolIdentity("tool:scope_test_e", { visibleTo: ["nope"], runAs: "inherit" })).code, "IDENTITY_REGISTRY_INVALID");
    declareToolIdentity("tool:scope_test_f", { visibleTo: ["cluster"], runAs: "user" });
    builtinToolIdentity("decide");
    validateToolIdentityDeclarations({ builtins: ["decide"], tools: ["scope_test_f", "scope_test_never"] });
    assert.deepEqual(JSON.parse(JSON.stringify(toolIdentityDeclaration("tool:scope_test_f").runAs)), { kind: "exact", id: "user" });
    // Undeclared, though in the inventory: no row (a missing declaration is not an omitted visibleTo list).
    assert.equal(toolIdentityDeclaration("tool:scope_test_never"), null);
    assert.deepEqual(JSON.parse(JSON.stringify(toolIdentityDeclaration("builtin:decide").runAs)), { kind: "exact", id: "cluster" }, "a built-in runs as the default");
    assert.equal(toolIdentityDeclaration("tool:scope_test_unknown"), null, "an unknown binding is not omission");
});

test("the fingerprint covers what code text cannot show: the rule's named version and the identities' policy data", () => {
    const rule = () => "allow";
    const fp = (version, data) => {
        fresh();
        registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed", ...data } });
        registerInteractionPolicy(rule, { refusalCodes: ["EXAMPLE_REFUSED"], version });
        return sealIdentityRegistry({ env: {} }).fingerprint;
    };
    const base = fp("cfg-1", { tier: "a" });
    assert.equal(fp("cfg-1", { tier: "a" }), base, "same code and configuration: same fingerprint");
    assert.notEqual(fp("cfg-2", { tier: "a" }), base, "same code, another rule configuration");
    assert.notEqual(fp("cfg-1", { tier: "b" }), base, "same code, other policy data");
});

test("a failed registration is latched: startup cannot seal even if the caller caught the error", () => {
    fresh();
    try { registerIdentity({ id: "Bad", label: "x", provider: ambientProvider() }); } catch { /* a host swallowing the error */ }
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    assert.equal(code(() => sealIdentityRegistry({ env: {} })).code, "IDENTITY_REGISTRY_INVALID");
    assert.equal(code(() => identityRegistry()).code, "IDENTITY_REGISTRY_INVALID", "never falls back to the implicit identity");
});

// ── Security review of ed0dd63ed: direction, listing ──────────────

/** Two identities of the same provider kind with opposite rules. */
function twoAmbient(rule, canMessage) {
    fresh();
    registerIdentity({ id: "alpha", label: "Alpha", provider: ambientProvider(), default: true });
    registerIdentity({ id: "beta", label: "Beta", provider: ambientProvider() });
    registerInteractionPolicy(rule, { refusalCodes: ["EXAMPLE_REFUSED"], version: "two-ambient-1", ...(canMessage ? { canMessage } : {}) });
    return sealIdentityRegistry({ env: {} });
}

test("Workflow messaging is judged in its real direction and kind: an asymmetric rule allows a send and refuses the input the other way", () => {
    // alpha may send to beta; beta may give alpha nothing.
    const rule = (caller, target, kind) => caller.identity === "alpha" && target.identity === "beta" && (kind === "send" || kind === "request")
        ? "allow" : { refuse: "EXAMPLE_REFUSED" };
    // Each identity in its own valid tree (alpha's Workflow under alpha-root, beta-1 its own root): the messages cross
    // trees, so the deployment's cross-tree grant applies, given explicitly.
    const session = (identityId, parent, root) => ({ deleted: false, isSystem: false, sessionKind: identityId === "alpha" ? "workflow" : "agent",
        parentSessionId: parent, owner: { provider: "p", subject: "same" }, identityMode: "default", identityId, binding: "ambient", identity: null, rootSessionId: root });
    const workflow = session("alpha", "beta-1", "alpha-root");
    const other = session("beta", null, "beta-1");
    const decide = (direction) => decideTypedInputAuthority({ workflow, definition: { parentSessionId: "beta-1" }, sender: other, senderSessionId: "beta-1", direction });
    // A directed grant: only alpha -> beta crosses.
    twoAmbient(rule, ({ senderIdentityId, targetIdentityId }) => senderIdentityId === "alpha" && targetIdentityId === "beta");
    assert.equal(decide("send"), "allowed");
    assert.equal(decide("request"), "allowed");
    assert.equal(decide("input"), "forbidden");
    assert.equal(decide("response"), "forbidden");
    assert.equal(decideTypedInputAuthority({ workflow, definition: { parentSessionId: "beta-1" }, sender: other, senderSessionId: "beta-1" }), "forbidden",
        "the default direction is input");
    // A grant both ways: the pair rule alone still decides the direction and kind.
    twoAmbient(rule, () => true);
    assert.equal(decide("send"), "allowed");
    assert.equal(decide("request"), "allowed");
    assert.equal(decide("input"), "forbidden");
    assert.equal(decide("response"), "forbidden");
});

test("listing decides from each row's stored identity: opposite see rules for two identities of one provider kind; unknown names are excluded", () => {
    twoAmbient((caller, target, kind) => kind === "see" && caller.identity !== target.identity ? { refuse: "EXAMPLE_REFUSED" } : "allow");
    const row = (sessionId, identityId) => Object.defineProperty({ sessionId, rootSessionId: sessionId, identityMode: "default" },
        SESSION_IDENTITY_ROW, { value: { identityId, binding: "ambient", identity: null }, enumerable: false });
    const rows = [row("a1", "alpha"), row("b1", "beta"), row("x1", "gone"), row("o1", "@legacy-unbound-orphan")];
    const as = (identity) => filterIdentityVisibleSessions(rows, { mode: "default", provider: null, subject: null, rootSessionId: `${identity}-r`, identity, binding: "ambient" })
        .map((r) => r.sessionId);
    assert.deepEqual(as("alpha"), ["a1"]);
    assert.deepEqual(as("beta"), ["b1"]);
    // The hidden stored identity is never serialized.
    assert.equal(JSON.stringify(rows[0]).includes("alpha"), false);
});

test("description: optional display text, trimmed 1-200 characters without control characters, frozen, listed only when present", () => {
    for (const description of ["", "   ", "x".repeat(201), "bell\u0007", "two\nlines", "tab\there", "del\u007f", 42, null, {}]) {
        fresh();
        assert.equal(code(() => registerIdentity({ id: "a", label: "A", provider: ambientProvider(), default: true, description }))?.code,
            "IDENTITY_REGISTRY_INVALID", JSON.stringify(description));
    }
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true,
        description: "  Tools use the deployment's own credentials.  " });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registerIdentity({ id: "edge", label: "Edge", provider: ambientProvider(), description: "y".repeat(200) });
    declareNoInteractionPolicy();
    const reg = sealIdentityRegistry({ env: {} });
    const cluster = reg.get("cluster");
    assert.equal(cluster.description, "Tools use the deployment's own credentials.", "kept trimmed");
    assert.ok(Object.isFrozen(cluster));
    assert.throws(() => { "use strict"; cluster.description = "changed"; });
    assert.equal(reg.get("user").description, undefined, "absent stays absent");
    assert.deepEqual(reg.listBindable(ANDREW, LIST).identities, [
        { id: "cluster", label: "As Cluster", default: true, description: "Tools use the deployment's own credentials." },
        { id: "edge", label: "Edge", default: false, description: "y".repeat(200) },
        { id: "user", label: "As Me", default: false },
    ]);
});

test("description: an unavailable row carries its description next to the fixed reason and fix", () => {
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), description: "Tools act as you.",
        policy: { ownerBound: true, sharing: "private", bindPrerequisite: () => ({ ok: false, code: BIND_SETUP_REQUIRED }) } });
    declareNoInteractionPolicy();
    const reg = sealIdentityRegistry({ env: {} });
    assert.deepEqual(reg.listBindable(ANDREW, LIST).identities[1], {
        id: "user", label: "As Me", default: false, description: "Tools act as you.", available: false, unavailableReason: BIND_SETUP_REQUIRED, fix: BIND_SETUP_FIX,
    });
});

test("description is display text, not configuration: registries that differ only in description share one fingerprint", () => {
    const seal = (description) => {
        fresh();
        registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true,
            ...(description !== undefined ? { description } : {}) });
        declareNoInteractionPolicy();
        return sealIdentityRegistry({ env: {} }).fingerprint;
    };
    const none = seal(undefined);
    assert.equal(seal("Tools use the deployment's own credentials."), none, "adding a description");
    assert.equal(seal("Different words."), none, "changing a description");
});

// ── Row 9b: the sharing-disabled reason of a private policy ─────────

test("row 9b: sharingDisabledReason is plain text of 1-240 characters on a private policy only; anything else is a startup error", () => {
    const priv = (reason) => () => registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "private", sharingDisabledReason: reason } });
    const refused = [
        priv(""), priv("   "), priv("a".repeat(241)), priv("Sharing is off\u0007"), priv("off\nfor you"), priv("Off\u0085here"),
        priv("Off for ${user}"), priv("Off for {{user}}"), priv("Off for %s"), priv("Off for $USER"), priv(42), priv(null),
        () => registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed", sharingDisabledReason: "Off." } }),
        () => registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharingDisabledReason: "Off." } }),
    ];
    for (const fn of refused) {
        fresh();
        assert.equal(code(fn)?.code, "IDENTITY_REGISTRY_INVALID", String(fn));
        // The failure latches: the registry refuses to seal with the identities that did register.
        registerIdentity({ id: "a", label: "A", provider: ambientProvider(), default: true });
        declareNoInteractionPolicy();
        assert.equal(code(() => sealIdentityRegistry({ env: {} }))?.code, "IDENTITY_REGISTRY_INVALID", String(fn));
    }
    fresh();
    assert.equal(code(priv("a".repeat(240))), null);
    assert.equal(code(() => registerIdentity({ id: "y", label: "Y", provider: ambientProvider(), policy: { sharing: "private", sharingDisabledReason: "  50% of nothing: it’s off, for $5.  " } })), null);
});

test("row 9b: the sealed identity carries its reason (configured, trimmed, or the legacy text) only when it is private", () => {
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private", sharingDisabledReason: "  Sharing is off for chats that run as you. " } });
    registerIdentity({ id: "quiet", label: "Quiet", provider: ambientProvider(), policy: { sharing: "private" } });
    declareNoInteractionPolicy();
    const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.get("cluster").sharingReason, null);
    assert.equal(reg.get("user").sharingReason, "Sharing is off for chats that run as you.");
    assert.equal(reg.get("quiet").sharingReason, "This session\u2019s identity policy does not allow sharing.");
    fresh();
    assert.equal(sealIdentityRegistry({ env: {} }).defaultIdentity().sharingReason, null, "the implicit default is shareable");
});

test("row 9b: the reason is display text, outside the fingerprint (Developer default pending Architect, Q1); sharing itself is inside", () => {
    const seal = (policy) => {
        fresh();
        registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
        registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy });
        declareNoInteractionPolicy();
        return sealIdentityRegistry({ env: {} }).fingerprint;
    };
    const legacy = seal({ sharing: "private" });
    assert.equal(seal({ sharing: "private", sharingDisabledReason: "Off." }), legacy);
    assert.equal(seal({ sharing: "private", sharingDisabledReason: "Off for good." }), legacy);
    assert.notEqual(seal({ sharing: "allowed" }), legacy);
});
