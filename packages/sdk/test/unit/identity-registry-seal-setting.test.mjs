/**
 * IDR-SEAL-2, the replacement of IDR-SEAL-1 under "only default is implicit".
 *
 * IDR-SEAL-1 checked that a registry sealed with the removed transitional rule refused (IDENTITY_INTERACTION_UNAVAILABLE)
 * once the live PILOTSWARM_USER_SESSION_INTERACTION setting departed from the value it sealed. That rule is gone: the
 * interaction decision now comes only from what the registry sealed (the implicit { default } with no pair rule, or the
 * deployment's registered rule). This test checks the same scenario (seal, then move the live setting away and back)
 * under the new rule: no decision, mode or fingerprint moves with the live setting, and the sealed rule cannot be
 * swapped out after the seal.
 *
 * Run: node --test test/unit/identity-registry-seal-setting.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, registerInteractionPolicy, declareNoInteractionPolicy, sealIdentityRegistry, identityRegistry,
    resetIdentityRegistryForTests, ambientProvider, ownerTokenBrokerProvider,
} from "../../dist/identity-registry.js";
import { configureUserSessionSettings, parseUserSessionSettings, resetUserSessionSettingsForTests } from "../../dist/user-session-settings.js";

const ANDREW = Object.freeze({ provider: "entra:tenant-a", subject: "andrew" });
const party = (identity, root, principal) => ({ identity, rootSessionId: root, principal });
const liveSetting = (value) => configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: value }));
const code = (fn) => { try { fn(); } catch (error) { return error.code; } return null; };

/** Every decision the old test made, plus a refused pair and a cross-tree message, as one comparable value. */
function decisions(reg) {
    const managed = party("default", "m1", null);
    const otherManaged = party("default", "m2", null);
    const userTree = party("user", "u1", ANDREW);
    return {
        mode: reg.interactionMode,
        fingerprint: reg.fingerprint,
        managedSeesUser: reg.interaction(managed, userTree, "see"),
        userSeesManaged: reg.interaction(userTree, managed, "see"),
        managedSendsManagedOtherTree: reg.interaction(managed, otherManaged, "send"),
        managedSeesManaged: reg.interaction(managed, party("default", "m1", null), "see"),
    };
}

test("IDR-SEAL-2 after the seal, a live interaction setting that departs from startup changes no decision, mode or fingerprint", (t) => {
    t.after(() => { resetUserSessionSettingsForTests(); resetIdentityRegistryForTests(); });

    // A deployment that registers a rule: the old scenario's pair (a managed session looking at a Run-as-me tree).
    // The rule reads no setting; it refuses default -> owner-bound "see" and allows everything else.
    resetIdentityRegistryForTests();
    liveSetting("open");
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "user", label: "Run as me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registerInteractionPolicy(
        (caller, target, kind) => (!caller.ownerBound && target.ownerBound && kind === "see" ? { refuse: "EXAMPLE_REFUSED" } : "allow"),
        { refusalCodes: ["EXAMPLE_REFUSED"], version: "seal-2" },
    );
    const reg = sealIdentityRegistry({ env: {} });
    const sealed = decisions(reg);
    assert.equal(sealed.mode, "rule");
    assert.deepEqual(sealed.managedSeesUser, { allow: false, code: "EXAMPLE_REFUSED", fixed: "IDENTITY_INTERACTION_REFUSED" }, "the sealed rule decides");
    assert.deepEqual(sealed.userSeesManaged, { allow: true });

    // The live setting departs (the old test's drift) and comes back: every decision stays the sealed rule's, never
    // IDENTITY_INTERACTION_UNAVAILABLE and never the setting's own answer.
    for (const value of ["isolated", "open", "isolated"]) {
        liveSetting(value);
        assert.deepEqual(decisions(reg), sealed, `live setting ${value}`);
        assert.deepEqual(decisions(identityRegistry()), sealed, `process registry, live setting ${value}`);
    }

    // Nor can the rule be swapped after the seal: a deny-all or a no-rule declaration is refused and decides nothing.
    assert.equal(code(() => registerInteractionPolicy(() => ({ refuse: "LATE_REFUSED" }), { refusalCodes: ["LATE_REFUSED"], version: "late" })), "IDENTITY_REGISTRY_SEALED");
    assert.equal(code(() => declareNoInteractionPolicy()), "IDENTITY_REGISTRY_SEALED");
    assert.deepEqual(decisions(identityRegistry()), sealed, "the sealed rule still decides");
});

test("IDR-SEAL-2 the implicit { default } has no pair rule to drift: a departed live setting decides nothing new", (t) => {
    t.after(() => { resetUserSessionSettingsForTests(); resetIdentityRegistryForTests(); });
    resetIdentityRegistryForTests();
    liveSetting("isolated");
    const reg = sealIdentityRegistry({ env: {} });
    const sealed = decisions(reg);
    assert.equal(reg.implicit, true);
    assert.equal(sealed.mode, "none");
    // Only "default" exists: "user" is unregistered (F2) in both directions; default -> default is allowed.
    assert.equal(sealed.managedSeesUser.allow, false);
    assert.equal(sealed.userSeesManaged.allow, false);
    assert.notEqual(sealed.managedSeesUser.code, "IDENTITY_INTERACTION_UNAVAILABLE");
    assert.deepEqual(sealed.managedSeesManaged, { allow: true });
    assert.deepEqual(sealed.managedSendsManagedOtherTree, { allow: true });
    for (const value of ["open", "isolated", "open"]) {
        liveSetting(value);
        assert.deepEqual(decisions(reg), sealed, `live setting ${value}`);
    }
});
