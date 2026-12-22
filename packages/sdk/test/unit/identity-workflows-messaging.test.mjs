/**
 * Workflow session-to-session messaging never crosses a Run-as-me tree. The locked
 * typed-input rule (send, typed input, receive admission, delivery and its retries) and the request rule refuse
 * any pair where either session is Run-as-me, unless both are Run-as-me sessions of the same principal in the same
 * tree. An unknown identity mode fails closed. Managed pairs are decided exactly as before.
 *
 * Run: node --test test/unit/identity-workflows-messaging.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { decideRequestAuthority, decideTypedInputAuthority, typedInputAuthority } from "../../dist/workflow/authority.js";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../dist/user-session-settings.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

// The deployment registers user: these pairs are Run-as-me sessions.
useRunAsMeRegistry();

// These cases cover the isolated interaction setting; the unconfigured default is open.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: "isolated" }));

const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };

function managed(owner = ALICE, extra = {}) {
    return { deleted: false, isSystem: false, sessionKind: null, parentSessionId: null, owner, identityMode: "default",
        identityId: "default", binding: "ambient", identity: null, rootSessionId: null, ...extra };
}
function user(principal, root, extra = {}) {
    return { deleted: false, isSystem: false, sessionKind: null, parentSessionId: null, owner: principal, identityMode: "user",
        identityId: "user", binding: "owner-token-broker", identity: principal, rootSessionId: root, ...extra };
}
const wf = (session, parentSessionId) => ({ ...session, sessionKind: "workflow", parentSessionId });
const decide = (workflow, sender, senderSessionId = "sender", parent = workflow.parentSessionId) =>
    decideTypedInputAuthority({ workflow, definition: { parentSessionId: parent }, sender, senderSessionId });

test("Run-as-me sender and Workflow in the same tree of the same principal are allowed", () => {
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), user(ALICE, "r1"), "child"), "allowed");
    // The Workflow's own parent, in its tree.
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), user(ALICE, "r1"), "r1"), "allowed");
});

test("same principal, another Run-as-me tree is forbidden, either direction", () => {
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), user(ALICE, "r2")), "forbidden");
    assert.equal(decide(wf(user(ALICE, "r2"), "r2"), user(ALICE, "r1")), "forbidden");
});

test("managed <-> Run-as-me of the same owner is forbidden, either direction", () => {
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), managed(ALICE)), "forbidden");
    assert.equal(decide(wf(managed(ALICE), "m1"), user(ALICE, "r1")), "forbidden");
    // Even when the sender is named as the Workflow's parent (a row that should not exist).
    assert.equal(decide(wf(managed(ALICE), "r1"), user(ALICE, "r1"), "r1"), "forbidden");
    assert.equal(decide(wf(user(ALICE, "r1"), "m1"), managed(ALICE), "m1"), "forbidden");
});

test("another principal, a system session, or a mismatched principal and owner is forbidden", () => {
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), user(BOB, "r1")), "forbidden");
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), { ...user(ALICE, "r1"), isSystem: true }), "forbidden");
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), { ...user(ALICE, "r1"), identity: BOB }), "forbidden");
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), { ...user(ALICE, "r1"), identity: null }), "forbidden");
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), { ...user(ALICE, "r1"), rootSessionId: null }), "forbidden");
});

test("an unknown or missing identity mode fails closed", () => {
    // The stored mode decides nothing (ASME-DELEAK): a party resolves only by its stored name and its provider pin, so an
    // unknown or missing name, or a missing, legacy or another provider's pin, is what fails closed.
    for (const name of [null, undefined, "", "regular", "USER", "@legacy-default"]) {
        assert.equal(decide(wf(managed(ALICE), "m1"), managed(ALICE, { identityId: name })), "forbidden", `sender name ${name}`);
        assert.equal(decide(wf(managed(ALICE, { identityId: name }), "m1"), managed(ALICE)), "forbidden", `workflow name ${name}`);
    }
    for (const binding of [null, undefined, "", "legacy:ambient", "owner-token-broker"]) {
        assert.equal(decide(wf(managed(ALICE), "m1"), managed(ALICE, { binding })), "forbidden", `sender pin ${binding}`);
        assert.equal(decide(wf(managed(ALICE, { binding }), "m1"), managed(ALICE)), "forbidden", `workflow pin ${binding}`);
    }
});

test("liveness is still decided first; managed pairs are decided as before", () => {
    assert.equal(decide(wf(user(ALICE, "r1"), "r1"), null), "unavailable");
    assert.equal(decide(wf(managed(ALICE), "m1"), managed(ALICE)), "allowed");
    assert.equal(decide(wf(managed(ALICE), "m1"), managed(BOB)), "forbidden");
    assert.equal(decide(wf(managed(null), "p"), managed(null), "p"), "allowed");
});

test("the request rule refuses a responder in another tree or identity mode", () => {
    const request = (requester, actor) => decideRequestAuthority({ requester, definition: { parentSessionId: requester.parentSessionId },
        actor, actorSessionId: "responder", responderSessionId: "responder" });
    assert.equal(request(wf(user(ALICE, "r1"), "r1"), user(ALICE, "r1")), "allowed");
    assert.equal(request(wf(user(ALICE, "r1"), "r1"), user(ALICE, "r2")), "refused");
    assert.equal(request(wf(user(ALICE, "r1"), "r1"), managed(ALICE)), "refused");
    assert.equal(request(wf(managed(ALICE), "m1"), user(ALICE, "r1")), "refused");
    assert.equal(request(wf(managed(ALICE), "m1"), managed(ALICE)), "allowed");
});

test("the catalog pre-check applies the same rule to catalog rows", async () => {
    const row = (id, extra) => ({ sessionId: id, deletedAt: null, isSystem: false, sessionKind: null, parentSessionId: null,
        owner: { ...ALICE, email: null, displayName: null }, rootSessionId: id, ...extra });
    const rows = {
        wf: row("wf", { sessionKind: "workflow", parentSessionId: "r1", rootSessionId: "r1", identityMode: "user", identityId: "user", identityBinding: "owner-token-broker", identity: ALICE }),
        same: row("same", { parentSessionId: "r1", rootSessionId: "r1", identityMode: "user", identityId: "user", identityBinding: "owner-token-broker", identity: ALICE }),
        other: row("other", { rootSessionId: "other", identityMode: "user", identityId: "user", identityBinding: "owner-token-broker", identity: ALICE }),
        managedAlice: row("managedAlice", { identityMode: "default", identityId: "default", identityBinding: "ambient", identity: null }),
    };
    const catalog = { getSession: async id => rows[id] ?? null };
    const store = { readDefinition: async () => ({ parentSessionId: "r1" }) };
    assert.equal(await typedInputAuthority(catalog, store, "wf", "same"), "allowed");
    assert.equal(await typedInputAuthority(catalog, store, "wf", "other"), "forbidden");
    assert.equal(await typedInputAuthority(catalog, store, "wf", "managedAlice"), "forbidden");
});
