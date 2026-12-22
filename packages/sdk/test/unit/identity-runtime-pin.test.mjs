/**
 * ASME-DELEAK commit 3a-1 (plan rev 2.2, section 0c): every runtime decision resolves a stored session through one
 * lookup of its persisted name plus its immutable provider pin (bindingOf). The stored mode decides nothing.
 *
 * - BC8: every caller passes the pin. A pin that is not the identity's own built-in key (another provider's, a legacy or
 *   custom key, NULL) leaves the row unresolved, even when the name and mode agree.
 * - BC1: an unresolved row is private and refused: owner-bound for reach, refused as a signal or webhook target.
 * - BC2: an unresolved row cannot be shared (IDENTITY_UNAVAILABLE 409), a nameless legacy default row included.
 * - BC11: facts of a private identity are dropped like an owner-bound one's; only a resolved, shareable identity's pass.
 * - An ambient identity literally named "user" is resolved by its name and pin like any other: it is not owner-bound.
 *
 * Run: node --test test/unit/identity-runtime-pin.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider,
} from "../../dist/identity-registry.js";
import {
    sessionIsOwnerBound, signalTargetRefusal, sharingRefusalFor, interactionParty, interactionPartyRef,
    dropIdentitySessionFacts, boundSessionIdentity, compatIdentityMode, rowCompatIdentityMode,
} from "../../dist/identity-sessions.js";
import { typedInputAuthority } from "../../dist/workflow/authority.js";
import { WebhookStore } from "../../dist/webhook-store.js";

const ALICE = Object.freeze({ provider: "entra", subject: "oid-alice" });

function seal() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "user", label: "Unrelated user", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerIdentity({ id: "quiet", label: "Quiet", provider: ambientProvider(), policy: { sharing: "private" } });
    registerIdentity({ id: "personal", label: "Personal", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: {} });
}
test.beforeEach(seal);
test.afterEach(() => resetIdentityRegistryForTests());

/** A stored identity as the catalog reports it (mode kept only because today's rows carry it). */
const row = (identity, mode, binding, owner = null) => ({
    identity, mode, binding, provider: owner?.provider ?? null, subject: owner?.subject ?? null, rootSessionId: "root-1",
});

const RESOLVED = {
    "default/ambient": row("default", "default", "ambient"),
    "user/ambient": row("user", "default", "ambient"),
    "quiet/ambient": row("quiet", "default", "ambient"),
    "personal/broker": row("personal", "user", "owner-token-broker", ALICE),
};
// Each one today resolves by name and mode (the pin is not passed), or by the mode alone for a nameless row.
const UNRESOLVED = {
    "user, broker pin": row("user", "default", "owner-token-broker"),
    "user, NULL pin": row("user", "default", null),
    "user, legacy pin": row("user", "default", "legacy:ambient"),
    "default, custom pin": row("default", "default", `custom:${"a".repeat(64)}`),
    "personal, ambient pin": row("personal", "user", "ambient", ALICE),
    "unknown name": row("no-such", "default", "ambient"),
    "nameless default": row(null, "default", "legacy:ambient"),
    "legacy default sentinel": row("@legacy-default", "default", "legacy:ambient"),
};

test("one lookup: a stored row resolves only by its exact name and its own built-in pin", () => {
    for (const [label, stored] of Object.entries(RESOLVED)) assert.equal(boundSessionIdentity(stored)?.id, stored.identity, label);
    for (const [label, stored] of Object.entries(UNRESOLVED)) assert.equal(boundSessionIdentity(stored), null, label);
    assert.equal(boundSessionIdentity(null), null);
});

test("BC1/BC8: reach follows the bound identity; an unresolved row is owner-bound (private), never reachable", () => {
    assert.equal(sessionIsOwnerBound(RESOLVED["default/ambient"]), false);
    assert.equal(sessionIsOwnerBound(RESOLVED["user/ambient"]), false, "a literal user name is not owner-bound");
    assert.equal(sessionIsOwnerBound(RESOLVED["personal/broker"]), true);
    for (const [label, stored] of Object.entries(UNRESOLVED)) assert.equal(sessionIsOwnerBound(stored), true, label);
});

test("BC1: a signal or webhook target must resolve to an identity that is not owner-bound", () => {
    assert.equal(signalTargetRefusal(RESOLVED["default/ambient"], "s1", "Raise signal"), null);
    assert.equal(signalTargetRefusal(RESOLVED["user/ambient"], "s1", "Raise signal"), null);
    for (const [label, stored] of [["personal", RESOLVED["personal/broker"]], ...Object.entries(UNRESOLVED)]) {
        const refusal = signalTargetRefusal(stored, "s1", "Raise signal");
        assert.equal(refusal?.code, "IDENTITY_SESSION_DENIED", label);
        assert.equal(refusal?.status, 403, label);
    }
});

test("BC2: an unresolved row cannot be shared (IDENTITY_UNAVAILABLE 409); a resolved row follows its policy", () => {
    assert.equal(sharingRefusalFor(RESOLVED["default/ambient"]), null);
    assert.equal(sharingRefusalFor(RESOLVED["user/ambient"]), null);
    assert.equal(sharingRefusalFor(RESOLVED["quiet/ambient"])?.code, "SHARING_DISABLED_BY_IDENTITY_POLICY");
    assert.equal(sharingRefusalFor(RESOLVED["personal/broker"])?.code, "SHARING_DISABLED_BY_IDENTITY_POLICY");
    for (const [label, stored] of Object.entries(UNRESOLVED)) {
        const refusal = sharingRefusalFor(stored);
        assert.deepEqual({ code: refusal?.code, status: refusal?.status }, { code: "IDENTITY_UNAVAILABLE", status: 409 }, label);
    }
});

test("BC8: an interaction party carries the pin; a pin mismatch is an unknown party", () => {
    assert.equal(interactionPartyRef(interactionParty(RESOLVED["user/ambient"], "s1")).identity, "user");
    assert.equal(interactionPartyRef(interactionParty(RESOLVED["personal/broker"], "s1")).identity, "personal");
    for (const [label, stored] of Object.entries(UNRESOLVED)) {
        assert.equal(interactionPartyRef(interactionParty(stored, "s1")).identity, null, label);
    }
});

test("BC11: facts pass only for sessions whose bound identity is shareable and not owner-bound", async () => {
    const stored = { s1: RESOLVED["default/ambient"], s2: RESOLVED["user/ambient"], s3: RESOLVED["quiet/ambient"],
        s4: RESOLVED["personal/broker"], s5: UNRESOLVED["user, broker pin"], s6: UNRESOLVED["nameless default"] };
    const catalog = { getSessionIdentity: async (id) => stored[id] ?? null };
    const rows = Object.keys(stored).map((sessionId) => ({ sessionId }));
    const kept = await dropIdentitySessionFacts(catalog, rows);
    assert.deepEqual(kept.map((r) => r.sessionId), ["s1", "s2"]);
});

test("BC3/BC5/BC6: the compatibility projection is 'default' only for a resolved identity that is not owner-bound; NULL fails closed", () => {
    for (const [name, r] of Object.entries(RESOLVED)) {
        assert.equal(compatIdentityMode(r.identity, r.binding), name === "personal/broker" ? "user" : "default", name);
    }
    for (const [name, r] of Object.entries(UNRESOLVED)) assert.equal(compatIdentityMode(r.identity, r.binding), "user", name);
    // A catalog SessionRow: only an explicit "default" projection is default; a NULL or unknown projection is private.
    assert.equal(rowCompatIdentityMode({ identityMode: "default", identityId: "default" }), "default");
    for (const r of [{ identityMode: null, identityId: null }, { identityMode: undefined, identityId: null }, { identityMode: "other", identityId: "default" },
        { identityMode: null, identityId: "default" }]) {
        assert.equal(rowCompatIdentityMode(r), "user", JSON.stringify(r));
    }
    // A catalog without the identity schema reports neither field: regular sessions only.
    assert.equal(rowCompatIdentityMode({}), "default");
});

test("BC4/BC8: a Workflow's typed input is allowed only when both sessions resolve by name and pin; an unresolved Workflow is never default authority", async () => {
    const sessionRow = (sessionId, extra) => ({ sessionId, owner: { ...ALICE }, isSystem: false, deletedAt: null, rootSessionId: "parent-1",
        identityId: "default", identityBinding: "ambient", identityMode: "default", ...extra });
    const run = (workflowExtra) => typedInputAuthority(
        { getSession: async (id) => id === "wf-1"
            ? sessionRow("wf-1", { sessionKind: "workflow", parentSessionId: "parent-1", ...workflowExtra })
            : sessionRow("parent-1", { sessionKind: "session", parentSessionId: null }) },
        { readDefinition: async () => ({ parentSessionId: "parent-1" }) },
        "wf-1", "parent-1");
    assert.equal(await run({}), "allowed", "control: both resolve");
    for (const [label, extra] of [
        ["another provider's pin", { identityBinding: "owner-token-broker" }],
        ["no pin", { identityBinding: null }],
        ["a legacy pin", { identityBinding: "legacy:ambient" }],
        ["no name, NULL mode", { identityId: null, identityMode: null }],
        ["no name, default mode", { identityId: null, identityMode: "default" }],
    ]) {
        assert.notEqual(await run(extra), "allowed", label);
    }
});

test("BC9: a webhook or signal target is read with its pin; a pin mismatch, a missing pin or an owner-bound identity is refused before any effect", async () => {
    const queries = [];
    const storeFor = (row) => new WebhookStore({ query: async (sql, args) => { queries.push(sql); return { rows: row ? [row] : [] }; } }, "cms");
    const dbRow = (identity, mode, binding, extra = {}) => ({ session_id: "s-1", identity_mode: mode, identity_provider: null, identity_subject: null,
        root_session_id: "s-1", incarnation: "i-1", identity, identity_binding: binding, ...extra });
    await storeFor(dbRow("default", "default", "ambient")).assertSignalTarget("s-1", "Signal");
    await storeFor(dbRow("user", "default", "ambient")).assertSignalTarget("s-1", "Signal");
    assert.match(queries[0], /identity_binding/, "the SELECT reads the pin");
    for (const [label, row] of [
        ["another provider's pin", dbRow("default", "default", "owner-token-broker")],
        ["no pin", dbRow("default", "default", null)],
        ["a custom key", dbRow("default", "default", `custom:${"c".repeat(64)}`)],
        ["the legacy default sentinel", dbRow("@legacy-default", "default", "legacy:ambient")],
        ["an owner-bound identity", dbRow("personal", "user", "owner-token-broker", { identity_provider: ALICE.provider, identity_subject: ALICE.subject })],
    ]) {
        await assert.rejects(storeFor(row).assertSignalTarget("s-1", "Signal"), (e) => e?.code === "IDENTITY_SESSION_DENIED" && e?.status === 403, label);
    }
    // No row: left to the caller's not-found answer.
    await storeFor(null).assertSignalTarget("s-1", "Signal");
});
