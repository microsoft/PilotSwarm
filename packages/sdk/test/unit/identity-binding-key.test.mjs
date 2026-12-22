/**
 * Requirement 2, "Provider pins survive restart": the provider binding key a session tree is pinned to, and the resolve
 * rule that compares it.
 *
 * - The key names only the credential provider: "ambient", "owner-token-broker", or "custom:" plus a sha256 of the
 *   custom provider's id and its getToken source. It holds no secret and no label, sharing or policy, so only a
 *   provider change changes it. It is the same for equal providers, in this process and in a new one.
 * - resolveSessionIdentityId with a stored binding: only the exact key of the registered identity's own built-in
 *   provider ("ambient" or "owner-token-broker") resolves; another key, an unknown or malformed key, or NULL (unproven)
 *   refuses even when the mode matches. A custom provider never binds, under its own key included. A legacy key
 *   ("legacy:" plus the kind the migration derived from the stored mode) never binds. A caller with no binding to pass
 *   (undefined) resolves nothing: every caller resolves with the pin (ASME-DELEAK).
 *
 * Run: node --test test/unit/identity-binding-key.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider, identityProviderBindingKey,
} from "../../dist/identity-registry.js";
import { resolveSessionIdentityId } from "../../dist/identity-sessions.js";

const CUSTOM_KEY = /^custom:[0-9a-f]{64}$/;

function custom(id, getToken = async () => { throw new Error("no token in this test"); }) {
    return { id, getToken };
}

function seal(...entries) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    for (const entry of entries) registerIdentity(entry);
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}

test.afterEach(() => resetIdentityRegistryForTests());

test("BK-1 the key names only the provider: ambient, owner-token broker, or a custom provider's id and code", () => {
    const registry = seal(
        { id: "x", label: "X", provider: ambientProvider() },
        { id: "me", label: "Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } },
        { id: "p", label: "P", provider: custom("provider-p") },
    );
    assert.equal(identityProviderBindingKey(registry.get("x")), "ambient");
    assert.equal(identityProviderBindingKey(registry.get("default")), "ambient");
    assert.equal(identityProviderBindingKey(registry.get("me")), "owner-token-broker");
    const p = identityProviderBindingKey(registry.get("p"));
    assert.match(p, CUSTOM_KEY);
    assert.ok(!p.includes("provider-p"), "the key is a digest, not the provider's id or code");
});

test("BK-2 the key is stable across a reseal (a new process) and ignores label, sharing and policy", () => {
    const first = identityProviderBindingKey(seal({ id: "p", label: "P", provider: custom("provider-p") }).get("p"));
    const again = identityProviderBindingKey(seal({ id: "p", label: "Renamed", provider: custom("provider-p"),
        policy: { sharing: "private", canBind: () => false } }).get("p"));
    assert.equal(again, first);
    const ambient = identityProviderBindingKey(seal({ id: "x", label: "X", provider: ambientProvider() }).get("x"));
    const ambientRelabeled = identityProviderBindingKey(seal({ id: "x", label: "Other", provider: ambientProvider(),
        policy: { sharing: "private" } }).get("x"));
    assert.equal(ambientRelabeled, ambient);
});

test("BK-3 another provider is another key: ambient vs custom, custom A vs custom B (id or code)", () => {
    const keyOf = (provider) => identityProviderBindingKey(seal({ id: "x", label: "X", provider }).get("x"));
    const ambient = keyOf(ambientProvider());
    const a = keyOf(custom("provider-a"));
    const b = keyOf(custom("provider-b"));
    const aOtherCode = keyOf(custom("provider-a", async () => { throw new Error("another implementation"); }));
    assert.equal(new Set([ambient, a, b, aOtherCode]).size, 4);
});

test("BK-4 resolve with a stored binding: equal resolves; another, unknown, malformed or NULL refuses, also when the mode matches", () => {
    const registry = seal({ id: "x", label: "X", provider: ambientProvider() }, { id: "p", label: "P", provider: custom("provider-p") });
    const pKey = identityProviderBindingKey(registry.get("p"));
    assert.equal(resolveSessionIdentityId("x", "default", "ambient"), "x");
    // Custom provider binding is disabled: its own key does not bind it.
    assert.equal(resolveSessionIdentityId("p", "default", pKey), null);
    // Same mode ("default"), other provider: refused.
    assert.equal(resolveSessionIdentityId("x", "default", pKey), null);
    assert.equal(resolveSessionIdentityId("p", "default", "ambient"), null);
    // An unknown or malformed key, or none (NULL is not proof of anything), refuses.
    assert.equal(resolveSessionIdentityId("x", "default", `custom:${"0".repeat(64)}`), null);
    assert.equal(resolveSessionIdentityId("x", "default", "AMBIENT"), null);
    assert.equal(resolveSessionIdentityId("x", "default", ""), null);
    assert.equal(resolveSessionIdentityId("x", "default", null), null);
    // A refusal never falls back to another identity.
    assert.equal(resolveSessionIdentityId("x", "default", "owner-token-broker"), null);
});

test("BK-5 a proven legacy key compares the kind the migration derived; it never matches a custom provider", () => {
    seal({ id: "x", label: "X", provider: ambientProvider() },
        { id: "me", label: "Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    // A legacy key never binds, even the kind the migration derived for the identity's own provider.
    assert.equal(resolveSessionIdentityId("x", "default", "legacy:ambient"), null);
    assert.equal(resolveSessionIdentityId("me", "user", "legacy:owner-token-broker"), null);
    assert.equal(resolveSessionIdentityId("x", "default", "legacy:owner-token-broker"), null);
    seal({ id: "x", label: "X", provider: custom("provider-p") });
    assert.equal(resolveSessionIdentityId("x", "default", "legacy:ambient"), null);
    assert.equal(resolveSessionIdentityId("x", "default", "legacy:custom"), null);
});

test("BK-6 a caller with no binding to pass keeps the id and mode check only (unchanged)", () => {
    seal({ id: "x", label: "X", provider: custom("provider-p") });
    // No binding to pass resolves nothing: every caller resolves with the pin (a built-in identity included).
    assert.equal(resolveSessionIdentityId("x", "default"), null);
    assert.equal(resolveSessionIdentityId("default", "default"), null);
    assert.equal(resolveSessionIdentityId("x", "user"), null);
    assert.equal(resolveSessionIdentityId("gone", "default"), null);
});
