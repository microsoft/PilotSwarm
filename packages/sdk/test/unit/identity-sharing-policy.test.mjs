/**
 * Row 9: sharing per session identity. Each registered identity's own policy.sharing ("allowed" | "private") decides,
 * not the stored identity mode. Two identities swap their settings across a restart (a reseal); only an enabled,
 * authorized share works, and a disabled identity's old grants and shared visibility give nobody a read.
 *
 * Real registry, real identity rules (identity-sessions) and the real access predicate (session-authz). Synthetic values.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../dist/identity-registry.js";
import { identityDenialFor, identitySharingFor, applyIdentitySharing } from "../../dist/identity-sessions.js";
import { evaluateSessionAccess } from "../../api/src/session-authz.js";

/** Two ambient identities; `privateId` is the one whose sharing is off. */
function deploy(privateId) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true,
        policy: { sharing: privateId === "default" ? "private" : "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(),
        policy: { sharing: privateId === "x" ? "private" : "allowed" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: {} });
}

// Every identity these suites register for a row is on the ambient provider: its built-in pin is "ambient".
const row = (identity, binding = "ambient") => ({ mode: "default", provider: null, subject: null, rootSessionId: "r1", incarnation: null, identity, binding });

/** The catalog's raw snapshot (DB facts) for a viewer, before the identity's sharing policy is applied. */
const raw = (over) => ({
    rootSessionId: "r1", isSystem: false, visibility: "private", owner: { provider: "test", subject: "alice" },
    viewerIsOwner: false, viewerShareAccess: null, identityMode: "default", identityOwner: null, viewerIsIdentityOwner: false, ...over,
});

const read = (snapshot) => evaluateSessionAccess("session:read", snapshot, { isAdmin: false });
const share = (snapshot) => evaluateSessionAccess("session:share", snapshot, { isAdmin: false });

test("identitySharingFor follows each identity's registered policy and swaps on a reseal", (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy("x");
    assert.equal(identitySharingFor("default", "default", "ambient"), "allowed");
    assert.equal(identitySharingFor("x", "default", "ambient"), "private");
    // A named identity this registry does not know is fail-closed private; so is a legacy row (no name, or a sentinel
    // under its legacy pin): it resolves to no identity and keeps no share permissions.
    assert.equal(identitySharingFor("gone", "default", "ambient"), "private");
    assert.equal(identitySharingFor(null, "default", "ambient"), "private");
    assert.equal(identitySharingFor("@legacy-default", "default", "legacy:ambient"), "private");
    assert.equal(identitySharingFor("@legacy-user", "user", "legacy:owner-token-broker"), "private");
    deploy("default");
    assert.equal(identitySharingFor("default", "default", "ambient"), "private");
    assert.equal(identitySharingFor("x", "default", "ambient"), "allowed");
});

test("share and visibility changes are refused for the private identity only, whatever the stored mode", (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy("x");
    assert.equal(identityDenialFor(row("default"), null, { isShareOrVisibility: true }), null);
    assert.match(String(identityDenialFor(row("x"), null, { isShareOrVisibility: true })), /cannot be shared/);
    deploy("default");
    assert.match(String(identityDenialFor(row("default"), null, { isShareOrVisibility: true })), /cannot be shared/);
    assert.equal(identityDenialFor(row("x"), null, { isShareOrVisibility: true }), null);
});

test("a private identity's old grant and shared visibility give no read or write; the owner keeps access", (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy("x");
    // Allowed identity: an existing grant and shared visibility work.
    const granted = applyIdentitySharing(raw({ viewerShareAccess: "write" }), "default", "default", "ambient");
    assert.equal(granted.sharing, "allowed");
    assert.equal(granted.viewerShareAccess, "write");
    assert.deepEqual(read(granted), { allowed: true });
    assert.equal(evaluateSessionAccess("session:write", granted, { isAdmin: false }).allowed, true);
    assert.deepEqual(read(applyIdentitySharing(raw({ visibility: "shared_read" }), "default", "default", "ambient")), { allowed: true });
    // Authorized share (the owner) works; an unauthorized one is refused without disclosing the session.
    assert.equal(share(applyIdentitySharing(raw({ viewerIsOwner: true }), "default", "default", "ambient")).allowed, true);
    assert.deepEqual(share(applyIdentitySharing(raw({}), "default", "default", "ambient")), { allowed: false, notFound: true });

    // Private identity: the same facts no longer reach anyone but the owner.
    const old = applyIdentitySharing(raw({ viewerShareAccess: "write", visibility: "shared_write" }), "x", "default", "ambient");
    assert.equal(old.sharing, "private");
    assert.equal(old.viewerShareAccess, null);
    assert.equal(old.visibility, "private");
    assert.deepEqual(read(old), { allowed: false, notFound: true });
    assert.equal(evaluateSessionAccess("session:write", old, { isAdmin: false }).allowed, false);
    const owner = applyIdentitySharing(raw({ viewerIsOwner: true, visibility: "shared_read" }), "x", "default", "ambient");
    assert.deepEqual(read(owner), { allowed: true });
    assert.equal(evaluateSessionAccess("session:write", owner, { isAdmin: false }).allowed, true);
    // Even the owner cannot share it.
    const ownerShare = share(owner);
    assert.equal(ownerShare.allowed, false);
    assert.match(String(ownerShare.reason), /sharing/i);
});

test("after the swap the old grants follow the new settings", (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy("x");
    const facts = raw({ viewerShareAccess: "read" });
    assert.deepEqual(read(applyIdentitySharing(facts, "default", "default", "ambient")), { allowed: true });
    assert.deepEqual(read(applyIdentitySharing(facts, "x", "default", "ambient")), { allowed: false, notFound: true });
    deploy("default");
    assert.deepEqual(read(applyIdentitySharing(facts, "default", "default", "ambient")), { allowed: false, notFound: true });
    assert.deepEqual(read(applyIdentitySharing(facts, "x", "default", "ambient")), { allowed: true });
});

test("an unresolved named identity gives no share access, the owner keeps access; legacy rows and user-mode rows keep their rules", (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy("x");
    const unknown = applyIdentitySharing(raw({ viewerShareAccess: "read", visibility: "shared_read" }), "gone", "default");
    assert.equal(unknown.sharing, "private");
    assert.equal(unknown.viewerShareAccess, null);
    assert.equal(unknown.visibility, "private");
    assert.deepEqual(read(unknown), { allowed: false, notFound: true });
    assert.deepEqual(read(applyIdentitySharing(raw({ viewerIsOwner: true }), "gone", "default")), { allowed: true });
    assert.match(String(identityDenialFor(row("gone"), null, { isShareOrVisibility: true })), /cannot be shared/);
    // Legacy rows (no named id, or a sentinel under its legacy pin) resolve to no identity: private, no share access.
    const legacy = applyIdentitySharing(raw({ viewerShareAccess: "read" }), null, "default", "ambient");
    assert.equal(legacy.sharing, "private");
    assert.deepEqual(read(legacy), { allowed: false, notFound: true });
    assert.match(String(identityDenialFor(row("@legacy-default", "legacy:ambient"), null, { isShareOrVisibility: true })), /cannot be shared/);
    assert.match(String(identityDenialFor(row(null), null, { isShareOrVisibility: true })), /cannot be shared/);
    const user = raw({ identityMode: "user", identityOwner: { provider: "test", subject: "alice" }, viewerIsIdentityOwner: false, viewerShareAccess: "read" });
    assert.deepEqual(read(applyIdentitySharing(user, null, "user")), { allowed: false, notFound: true, identity: true });
});

// ── Row 9b: one typed decision from the policy alone ─────────────────

const REASON = "Sharing is off in this example.";

/** A private DEFAULT and a shareable non-default whose label reads like a personal identity: only the policy decides. */
async function deployInverted() {
    const { ownerTokenBrokerProvider } = await import("../../dist/identity-registry.js");
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Shared Workspace", provider: ambientProvider(), default: true,
        policy: { sharing: "private", sharingDisabledReason: REASON } });
    registerIdentity({ id: "as-me", label: "As Me", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerIdentity({ id: "owner", label: "Mine", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: {} });
}

test("row 9b: sessionSharingFor decides from the exact identity's policy, never its id, label or provider", async (t) => {
    t.after(resetIdentityRegistryForTests);
    const { sessionSharingFor, SHARING_DISABLED_BY_IDENTITY_POLICY } = await import("../../dist/identity-sessions.js");
    await deployInverted();
    assert.equal(SHARING_DISABLED_BY_IDENTITY_POLICY, "SHARING_DISABLED_BY_IDENTITY_POLICY");
    assert.deepEqual(sessionSharingFor("default", "default", "ambient"), { allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason: REASON });
    assert.deepEqual(sessionSharingFor("as-me", "default", "ambient"), { allowed: true });
    assert.deepEqual(sessionSharingFor("owner", "user", "owner-token-broker"), { allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason: "This session\u2019s identity policy does not allow sharing." });
    // A legacy default row (no name) resolves to no identity: no decision, never the default's.
    assert.equal(sessionSharingFor(null, "default", "ambient"), null);
    // Unresolved: no decision at all, never another identity's.
    assert.equal(sessionSharingFor("gone", "default"), null);
    // The stored mode decides nothing: the name and its own provider's pin resolve; another provider's pin does not.
    assert.deepEqual(sessionSharingFor("owner", "default", "owner-token-broker"), sessionSharingFor("owner", "user", "owner-token-broker"));
    assert.equal(sessionSharingFor("owner", "user", "ambient"), null, "a name under another provider's pin does not resolve");
    assert.ok(Object.isFrozen(sessionSharingFor("default", "default", "ambient")));
    // The boolean answers agree with the typed one.
    assert.equal(identitySharingFor("default", "default", "ambient"), "private");
    assert.equal(identitySharingFor("as-me", "default", "ambient"), "allowed");
});

test("row 9b: sharingRefusalFor: a known private policy is the typed 403; an unresolved identity is IDENTITY_UNAVAILABLE, never a reason", async (t) => {
    t.after(resetIdentityRegistryForTests);
    const { sharingRefusalFor, SharingDisabledError, isSharingDisabledError } = await import("../../dist/identity-sessions.js");
    await deployInverted();
    const refusal = sharingRefusalFor(row("default"));
    assert.ok(refusal instanceof SharingDisabledError);
    assert.ok(isSharingDisabledError(refusal));
    assert.equal(refusal.status, 403);
    assert.equal(refusal.code, "SHARING_DISABLED_BY_IDENTITY_POLICY");
    assert.equal(refusal.message, REASON);
    assert.equal(refusal.retryable, false);
    assert.deepEqual(JSON.parse(JSON.stringify(refusal)), {
        ok: false, code: "SHARING_DISABLED_BY_IDENTITY_POLICY", error: REASON, identityId: "default", identityLabel: "Shared Workspace",
        sharing: { allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason: REASON },
    });
    assert.equal(sharingRefusalFor(row("as-me")), null, "a label is not a policy");
    assert.equal(sharingRefusalFor(null), null, "no identity row: nothing to refuse here");
    for (const unresolved of [row("gone"), { ...row("nobody"), mode: "user" }]) {
        const error = sharingRefusalFor(unresolved);
        assert.equal(error?.code, "IDENTITY_UNAVAILABLE", JSON.stringify(unresolved));
        assert.equal(error.status, 409);
        assert.equal(isSharingDisabledError(error), false);
        assert.equal(error.sharing, undefined);
    }
});

test("row 9b: the access snapshot carries the typed decision and the identity of a resolved row only", async (t) => {
    t.after(resetIdentityRegistryForTests);
    await deployInverted();
    const priv = applyIdentitySharing(raw({ viewerIsOwner: true }), "default", "default", "ambient");
    assert.deepEqual(priv.sharingDecision, { allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason: REASON });
    assert.equal(priv.identityId, "default");
    assert.equal(priv.identityLabel, "Shared Workspace");
    const open = applyIdentitySharing(raw({ viewerIsOwner: true }), "as-me", "default", "ambient");
    assert.deepEqual(open.sharingDecision, { allowed: true });
    const gone = applyIdentitySharing(raw({ viewerIsOwner: true }), "gone", "default");
    assert.equal(gone.sharingDecision, undefined);
    assert.equal(gone.identityId, undefined);
});

// ── Sharing levels, owner-bound identities included ─────────────────

test("sharing levels: an owner-bound session follows its identity's level, and only its owner manages it", async (t) => {
    t.after(resetIdentityRegistryForTests);
    const { ownerTokenBrokerProvider } = await import("../../dist/identity-registry.js");
    const { sharingRefusalFor, sessionSharingFor } = await import("../../dist/identity-sessions.js");
    const seal = (sharing, extra = {}) => {
        resetIdentityRegistryForTests();
        registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
        registerIdentity({ id: "mine", label: "Mine", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing, ...extra } });
        declareNoInteractionPolicy();
        sealIdentityRegistry({ env: {} });
    };
    const alice = { provider: "test", subject: "alice" };
    const stored = { mode: "user", ...alice, rootSessionId: "r1", incarnation: null, identity: "mine", binding: "owner-token-broker" };
    const seen = (over) => applyIdentitySharing(raw({ identityMode: "user", identityOwner: alice, ...over }), "mine", "user", "owner-token-broker");
    const may = (snapshot, isAdmin = false) => Object.fromEntries(["read", "write", "manage", "destroy", "share", "files"].map((kind) => {
        const answer = evaluateSessionAccess(`session:${kind}`, snapshot, { isAdmin });
        return [kind, answer.allowed ? "yes" : answer.notFound ? "hidden" : "no"];
    }));
    const hidden = { read: "hidden", write: "hidden", manage: "hidden", destroy: "hidden", share: "hidden", files: "hidden" };
    const reader = { read: "yes", write: "no", manage: "no", destroy: "no", share: "no", files: "no" };
    const owner = { viewerIsOwner: true, viewerIsIdentityOwner: true };

    for (const [sharing, wantRead, wantWrite] of [["private", hidden, hidden], ["read", reader, reader], ["allowed", reader, { ...reader, write: "yes" }]]) {
        seal(sharing);
        for (const isAdmin of [false, true]) {
            assert.deepEqual(may(seen({ viewerShareAccess: "read" }), isAdmin), wantRead, `${sharing}, read grant`);
            assert.deepEqual(may(seen({ viewerShareAccess: "write" }), isAdmin), wantWrite, `${sharing}, write grant`);
            assert.deepEqual(may(seen({ visibility: "shared_write" }), isAdmin), wantWrite, `${sharing}, shared_write`);
            assert.deepEqual(may(seen({}), isAdmin), hidden, `${sharing}, no share`);
        }
        assert.equal(may(seen(owner)).share, sharing === "private" ? "no" : "yes");
        assert.equal(sharingRefusalFor(stored, "read")?.code ?? null, sharing === "private" ? "SHARING_DISABLED_BY_IDENTITY_POLICY" : null);
        assert.equal(sharingRefusalFor(stored, "write")?.code ?? null, sharing === "allowed" ? null : "SHARING_DISABLED_BY_IDENTITY_POLICY");
        assert.equal(sharingRefusalFor(stored, "link")?.code, "SHARING_DISABLED_BY_IDENTITY_POLICY", "no public link at any level");
    }
    seal("read", { sharingDisabledReason: REASON });
    assert.deepEqual(sessionSharingFor("mine", "user", "owner-token-broker"),
        { allowed: true, access: "read", reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason: REASON, usesOwnerSignIn: true });
    assert.throws(() => seal(undefined), { code: "IDENTITY_REGISTRY_INVALID" }, "an owner-bound identity names its level");
});
