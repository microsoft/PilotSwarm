/**
 * ASME-DELEAK commit 1: the generic identity contracts. An identity is one opaque registered name. A stored tree resolves
 * only through its exact name plus its immutable built-in provider pin (bindingOf). Custom provider binding stays
 * disabled: a source-text key cannot tell a changed credential configuration from an unchanged one. How credentials are obtained is the pinned provider's
 * behaviour, never a class or capability of the identity (Q2), so the registry exposes none. The eligibility contracts
 * carry generic names beside the old ones.
 *
 * Run: node --test test/unit/identity-generic-contracts.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider, identityProviderBindingKey, identityLookup, identityBindingOf,
} from "../../dist/identity-registry.js";
import * as eligibility from "../../dist/identity-eligibility.js";
import * as sdk from "../../dist/index.js";

const fresh = () => resetIdentityRegistryForTests();
test.afterEach(fresh);

/** A custom provider whose getToken text is the same for every configuration; only the captured configuration differs. */
const customWith = (id, config) => ({ id, getToken: async () => ({ token: config.principal }) });
const custom = (id) => customWith(id, { principal: "reports-a" });

/** Four registrations, none with a name PilotSwarm knows: ambient "user", a service identity, two owner-bound ones. */
function registerFour() {
    registerIdentity({ id: "cluster", label: "Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "user", label: "Unrelated user", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerIdentity({ id: "svc-reports", label: "Reports service", provider: custom("reports"), policy: { sharing: "private" } });
    registerIdentity({ id: "personal", label: "Personal", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registerIdentity({ id: "personal-2", label: "Personal two", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: {} });
}

const CLASS_LIKE = /capabilit|credentialclass|ownertoken|projectedmode|identitymode/i;

test("Q2: no identity class or capability anywhere a consumer can read one", () => {
    const reg = registerFour();
    for (const id of reg.ids()) {
        const b = reg.bindingOf(id, identityProviderBindingKey(reg.get(id)));
        if (reg.get(id).providerKind === "custom") assert.equal(b, null, `${id}: custom binding is disabled`);
        else {
            assert.deepEqual(Object.keys(b).sort(), ["id", "label", "providerKey"], `${id}: a binding is the name, its label and its pin`);
            assert.ok(Object.isFrozen(b));
        }
        assert.equal(Object.keys(reg.get(id)).some((key) => /capabilit|credentialclass/i.test(key)), false, `${id}: no capabilities on the registration`);
    }
    assert.deepEqual(Object.keys(identityLookup()).filter((key) => CLASS_LIKE.test(key)), [], "the lookup exposes no class, capability or session mode");
    assert.equal("identityCapabilitiesOf" in sdk || "IDENTITY_CREDENTIAL_CLASSES" in sdk || "identityMcpContextOf" in sdk, false);
});

test("an unrelated identity literally named user is ambient: no owner token, no privacy, no owner-bound binding", () => {
    const reg = registerFour();
    const b = reg.bindingOf("user", "ambient");
    assert.deepEqual(b, { id: "user", label: "Unrelated user", providerKey: "ambient" });
    // Its name never selects the owner-token broker: an owner-token pin does not match it.
    assert.equal(reg.bindingOf("user", "owner-token-broker"), null);
});

test("a non-default service identity on a custom provider never binds: custom binding is disabled, its own key included", () => {
    const reg = registerFour();
    const key = identityProviderBindingKey(reg.get("svc-reports"));
    assert.match(key, /^custom:[0-9a-f]{64}$/);
    assert.equal(reg.defaultIdentity().id, "cluster", "it is not the default");
    for (const pin of [key, "ambient", "owner-token-broker", `custom:${"0".repeat(64)}`, "legacy:ambient", null, undefined, ""]) {
        assert.equal(reg.bindingOf("svc-reports", pin), null, `pin ${pin} refuses`);
    }
});

test("blocker 4: the same id and function text with another captured credential configuration is not the same binding", () => {
    const keyOf = (config) => {
        fresh();
        registerIdentity({ id: "cluster", label: "Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
        registerIdentity({ id: "svc-reports", label: "Reports", provider: customWith("reports", config), policy: { sharing: "private" } });
        declareNoInteractionPolicy();
        const reg = sealIdentityRegistry({ env: {} });
        return { reg, key: identityProviderBindingKey(reg.get("svc-reports")) };
    };
    const before = keyOf({ principal: "reports-a" });
    const after = keyOf({ principal: "reports-b" });
    // The source-text key cannot see the change, so it is never accepted as a pin.
    assert.equal(after.key, before.key);
    assert.equal(after.reg.bindingOf("svc-reports", before.key), null, "a tree pinned before the change does not bind after it");
});

test("two owner-bound registrations on the same provider are two identities: the same pin, different names", () => {
    const reg = registerFour();
    const a = reg.bindingOf("personal", "owner-token-broker");
    const b = reg.bindingOf("personal-2", "owner-token-broker");
    assert.deepEqual([a.id, b.id], ["personal", "personal-2"]);
    assert.equal(a.providerKey, b.providerKey);
    assert.notDeepEqual(a, b, "a shared provider does not make them one identity");
    // No mode-inferred legacy key binds (Q1=A: no retained PR 457 rows; no inference, no fallback).
    assert.equal(reg.bindingOf("personal-2", "legacy:owner-token-broker"), null);
    assert.equal(reg.bindingOf("personal-2", "legacy:ambient"), null);
    assert.equal(reg.bindingOf("personal-2", "ambient"), null, "a provider swap refuses");
});

test("an unknown, malformed or sentinel name is refused, whatever the pin", () => {
    const reg = registerFour();
    for (const name of ["no-such", "Bad Name", "", null, undefined, 7, "@legacy-user", "@legacy-default", "default", "as-me"]) {
        for (const pin of ["ambient", "owner-token-broker", "legacy:ambient", "legacy:owner-token-broker"]) {
            assert.equal(reg.bindingOf(name, pin), null, `${String(name)} / ${pin}`);
        }
    }
});

test("the implicit deployment: only default binds, under the ambient key", () => {
    const reg = sealIdentityRegistry({ env: {} });
    assert.equal(reg.bindingOf("default", "ambient")?.id, "default");
    assert.equal(reg.bindingOf("user", "owner-token-broker"), null, "PilotSwarm never adds user");
    assert.equal(identityBindingOf("default", "ambient")?.providerKey, "ambient", "the free function reads the sealed registry");
});

test("the lookup interface has no projected mode, and answers as the registry does", () => {
    const reg = registerFour();
    const lookup = identityLookup();
    assert.equal("projectedMode" in lookup, false);
    assert.equal(Object.isFrozen(lookup), true);
    assert.deepEqual(lookup.ids(), reg.ids());
    assert.equal(lookup.get("personal"), reg.get("personal"));
    assert.equal(lookup.defaultIdentity(), reg.defaultIdentity());
    assert.equal(lookup.fingerprint, reg.fingerprint);
    assert.deepEqual(lookup.bindingOf("personal", "owner-token-broker"), reg.bindingOf("personal", "owner-token-broker"));
    assert.equal(typeof lookup.listBindable, "function");
    assert.equal(typeof lookup.resolveCreate, "function");
    assert.equal(typeof lookup.interaction, "function");
});

test("the new contracts do not change the registry fingerprint", () => {
    const first = registerFour().fingerprint;
    fresh();
    assert.equal(registerFour().fingerprint, first);
});

test("the eligibility contracts have generic names beside the old ones", async () => {
    assert.equal(eligibility.identityEligibility, eligibility.runAsMeEligibility);
    assert.equal(eligibility.staticIdentitySupport, eligibility.staticRunAsMeSupport);
    assert.equal(eligibility.buildIdentityEligibilitySnapshot, eligibility.buildRunAsMeEligibilitySnapshot);
    assert.equal(sdk.identityEligibility, sdk.runAsMeEligibility);
    assert.equal(typeof sdk.publishIdentityEligibility, "function");
    assert.equal(sdk.publishIdentityEligibility, eligibility.publishIdentityEligibility);

    const written = [];
    const snapshot = eligibility.buildIdentityEligibilitySnapshot([], { catalog: {}, flags: {} }, { workerVersion: "t", computedAt: "now" });
    assert.equal(await eligibility.publishIdentityEligibility({ write: async (s) => { written.push(s); } }, snapshot), true);
    assert.deepEqual(written, [snapshot]);
    // Never throws: no store, or a store that fails, is reported as not published.
    assert.equal(await eligibility.publishIdentityEligibility(null, snapshot), false);
    const warn = console.warn; console.warn = () => {};
    try {
        assert.equal(await eligibility.publishIdentityEligibility({ write: async () => { throw new Error("down"); } }, snapshot), false);
    } finally { console.warn = warn; }
});

test("BC14: a system root resolves its binding explicitly (name and built-in pin); a create boundary passes the verified pin; none for a custom default", () => {
    fresh();
    registerFour();
    assert.deepEqual({ ...sdk.systemRootBinding() }, { identityId: "cluster", identityPin: "ambient" });
    assert.deepEqual({ ...sdk.rootIdentityBinding("personal") }, { identityId: "personal", identityPin: "owner-token-broker" });
    assert.equal(sdk.rootIdentityBinding("no-such"), null);
    // A custom identity's key is returned as is; it does not bind (custom binding disabled), so storage refuses it.
    const customPin = sdk.rootIdentityBinding("svc-reports").identityPin;
    assert.match(customPin, /^custom:[0-9a-f]{64}$/);
    assert.equal(sdk.identityRegistry().bindingOf("svc-reports", customPin), null);
    // A deployment whose default is a custom provider has no ambient identity for a system root: no binding, never a default.
    fresh();
    registerIdentity({ id: "svc", label: "Svc", provider: custom("svc"), default: true });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    assert.equal(sdk.systemRootBinding(), null);
    fresh();
});
