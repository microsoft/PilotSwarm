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

const row = (identity) => ({ mode: "default", provider: null, subject: null, rootSessionId: "r1", incarnation: null, identity });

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
    assert.equal(identitySharingFor("default", "default"), "allowed");
    assert.equal(identitySharingFor("x", "default"), "private");
    // A named identity this registry does not know is fail-closed private; a legacy row follows its pinned identity.
    assert.equal(identitySharingFor("gone", "default"), "private");
    assert.equal(identitySharingFor(null, "default"), "allowed");
    assert.equal(identitySharingFor("@legacy-default", "default"), "allowed");
    assert.equal(identitySharingFor("@legacy-user", "user"), null);
    deploy("default");
    assert.equal(identitySharingFor("default", "default"), "private");
    assert.equal(identitySharingFor("x", "default"), "allowed");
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
    const granted = applyIdentitySharing(raw({ viewerShareAccess: "write" }), "default", "default");
    assert.equal(granted.sharing, "allowed");
    assert.equal(granted.viewerShareAccess, "write");
    assert.deepEqual(read(granted), { allowed: true });
    assert.equal(evaluateSessionAccess("session:write", granted, { isAdmin: false }).allowed, true);
    assert.deepEqual(read(applyIdentitySharing(raw({ visibility: "shared_read" }), "default", "default")), { allowed: true });
    // Authorized share (the owner) works; an unauthorized one is refused without disclosing the session.
    assert.equal(share(applyIdentitySharing(raw({ viewerIsOwner: true }), "default", "default")).allowed, true);
    assert.deepEqual(share(applyIdentitySharing(raw({}), "default", "default")), { allowed: false, notFound: true });

    // Private identity: the same facts no longer reach anyone but the owner.
    const old = applyIdentitySharing(raw({ viewerShareAccess: "write", visibility: "shared_write" }), "x", "default");
    assert.equal(old.sharing, "private");
    assert.equal(old.viewerShareAccess, null);
    assert.equal(old.visibility, "private");
    assert.deepEqual(read(old), { allowed: false, notFound: true });
    assert.equal(evaluateSessionAccess("session:write", old, { isAdmin: false }).allowed, false);
    const owner = applyIdentitySharing(raw({ viewerIsOwner: true, visibility: "shared_read" }), "x", "default");
    assert.deepEqual(read(owner), { allowed: true });
    assert.equal(evaluateSessionAccess("session:write", owner, { isAdmin: false }).allowed, true);
    // Even the owner cannot share it.
    const ownerShare = share(owner);
    assert.equal(ownerShare.allowed, false);
    assert.match(String(ownerShare.reason), /sharing/i);
});

test("the policy is read at each call: after a swap the same snapshot facts follow the new settings (the catalog revokes stored grants on tightening; local test)", (t) => {
    t.after(resetIdentityRegistryForTests);
    deploy("x");
    const facts = raw({ viewerShareAccess: "read" });
    assert.deepEqual(read(applyIdentitySharing(facts, "default", "default")), { allowed: true });
    assert.deepEqual(read(applyIdentitySharing(facts, "x", "default")), { allowed: false, notFound: true });
    deploy("default");
    assert.deepEqual(read(applyIdentitySharing(facts, "default", "default")), { allowed: false, notFound: true });
    assert.deepEqual(read(applyIdentitySharing(facts, "x", "default")), { allowed: true });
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
    // Legacy rows (no named id, or a sentinel) follow their pinned identity: "default" is allowed here.
    const legacy = applyIdentitySharing(raw({ viewerShareAccess: "read" }), null, "default");
    assert.equal(legacy.sharing, "allowed");
    assert.deepEqual(read(legacy), { allowed: true });
    assert.equal(identityDenialFor(row("@legacy-default"), null, { isShareOrVisibility: true }), null);
    assert.equal(identityDenialFor(row(null), null, { isShareOrVisibility: true }), null);
    const user = raw({ identityMode: "user", identityOwner: { provider: "test", subject: "alice" }, viewerIsIdentityOwner: false, viewerShareAccess: "read" });
    assert.deepEqual(read(applyIdentitySharing(user, null, "user")), { allowed: false, notFound: true, identity: true });
});
