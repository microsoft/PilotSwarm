/**
 * START-ID (item 6): the create-selector normalizer and its fixed refusals (spec team/api/specs/start-id, errors).
 *
 * readCreateSelector(raw, options) decides on the raw input, before any stripping, by raw presence (Object.hasOwn):
 *   0 a repeated selector, retired or override key in the raw JSON text   → IDENTITY_SELECTOR_CONFLICT
 *   1 a retired key (identityMode, identity_mode), whatever its value       → IDENTITY_SELECTOR_INVALID "retired"
 *   2 an owner or credential override key (public input)                    → IDENTITY_SELECTOR_INVALID "owner-override"
 *   3 a child with any selector, retired, override or identity-like key     → IDENTITY_SELECTOR_INVALID "child"
 *   4 more than one supported selector, even if equal                       → IDENTITY_SELECTOR_CONFLICT
 *   5 a supported selector that is not a name of the registry's grammar     → IDENTITY_SELECTOR_INVALID "malformed"
 *   6 an unsupported identity-like spelling                                 → IDENTITY_SELECTOR_INVALID "malformed"
 * It returns { identityId } for one name, or {} for true omission.
 *
 * Run: node --test test/unit/identity-create-selector.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { identityBindError, isIdentityBindError } from "../../dist/identity-registry.js";

const selector = await import("../../dist/identity-selector.js").catch(() => ({}));
const fn = (name) => {
    assert.equal(typeof selector[name], "function", `${name} is exported from identity-selector`);
    return selector[name];
};

/** The fixed wire form a surface sends for a refusal. */
const wire = (error) => ({ status: error.status, code: error.code, error: error.message, ...(error.fix ? { fix: error.fix } : {}) });
const refusal = (thunk) => {
    try { thunk(); } catch (error) { assert.ok(isIdentityBindError(error), `a fixed identity refusal, not ${error?.name}: ${error?.message}`); return wire(error); }
    assert.fail("expected a refusal");
};

const RETIRED = { status: 400, code: "IDENTITY_SELECTOR_INVALID", error: "identityMode is not supported.", fix: "Send identity instead." };
const MALFORMED = { status: 400, code: "IDENTITY_SELECTOR_INVALID", error: "Invalid identity selector.", fix: "Supply a nonempty logical name in identity." };
const OVERRIDE = { status: 400, code: "IDENTITY_SELECTOR_INVALID", error: "The caller cannot set the session owner or credentials.", fix: "Send only the logical identity and ordinary create options." };
const CHILD = { status: 400, code: "IDENTITY_SELECTOR_INVALID", error: "Child sessions inherit their parent’s identity.", fix: "Omit the identity parameter." };
const MIXED = { status: 400, code: "IDENTITY_SELECTOR_CONFLICT", error: "Multiple identity selectors were supplied.", fix: "Send identity alone." };

test("the spec's fixed refusal texts: retired, malformed, child, mixed, owner mismatch, user authentication (401 and service-only 403)", () => {
    assert.deepEqual(wire(identityBindError("IDENTITY_SELECTOR_INVALID", "retired")), RETIRED);
    assert.deepEqual(wire(identityBindError("IDENTITY_SELECTOR_INVALID", "malformed")), MALFORMED);
    assert.deepEqual(wire(identityBindError("IDENTITY_SELECTOR_INVALID", "child")), CHILD);
    assert.deepEqual(wire(identityBindError("IDENTITY_SELECTOR_CONFLICT")), MIXED);
    assert.deepEqual(wire(identityBindError("IDENTITY_OWNER_MISMATCH")), {
        status: 403, code: "IDENTITY_OWNER_MISMATCH", error: "You can create this session only for yourself.",
        fix: "Remove owner overrides and sign in with your own account.",
    });
    assert.deepEqual(wire(identityBindError("IDENTITY_USER_AUTHENTICATION_REQUIRED")), {
        status: 401, code: "IDENTITY_USER_AUTHENTICATION_REQUIRED", error: "A verified user sign-in is required to create this session.",
        fix: "Sign in with your own account for this API. For personal MCP, use pilotswarm auth login --api-url with the configured Web API URL.",
    });
    assert.deepEqual(wire(identityBindError("IDENTITY_USER_AUTHENTICATION_REQUIRED", "service-only")), {
        status: 403, code: "IDENTITY_USER_AUTHENTICATION_REQUIRED", error: "This connection cannot create a session on your behalf.",
        fix: "Use personal Web API mode with your own Entra login, without a static token or shared HTTP connection.",
    });
    // Existing texts are unchanged.
    assert.deepEqual(wire(identityBindError("IDENTITY_NOT_BINDABLE")), { status: 403, code: "IDENTITY_NOT_BINDABLE", error: "This identity is not available for binding." });
    assert.deepEqual(wire(identityBindError("IDENTITY_BIND_CHECK_UNAVAILABLE")), { status: 503, code: "IDENTITY_BIND_CHECK_UNAVAILABLE", error: "Identity selection is temporarily unavailable." });
});

test("omission is {}; one exact name is returned as identityId, literally (no trim, no case fold, 'default' and 'user' are names)", () => {
    const read = fn("readCreateSelector");
    assert.deepEqual(read({}), {});
    assert.deepEqual(read({ model: "m" }), {});
    for (const name of ["as-me", "default", "user", "work", "a", "x".repeat(40)]) {
        assert.deepEqual(read({ identity: name }), { identityId: name });
    }
    assert.deepEqual(read({ identityId: "work" }, { accepted: ["identity", "identityId"] }), { identityId: "work" });
    assert.deepEqual(read({ identity_id: "work" }, { accepted: ["identity", "identity_id"] }), { identityId: "work" });
});

test("check 5: a present selector that is not a registry name is malformed, by raw presence (undefined and null included)", () => {
    const read = fn("readCreateSelector");
    for (const value of [undefined, null, "", " as-me", "as-me ", "As-Me", "as_me", "as me", "x".repeat(41), 42, true, ["as-me"], { id: "as-me" }]) {
        assert.deepEqual(refusal(() => read({ identity: value })), MALFORMED, JSON.stringify(value) ?? "undefined");
    }
    // The same grammar on every supported deprecated spelling.
    for (const value of [undefined, null, "", "As-Me"]) {
        assert.deepEqual(refusal(() => read({ identityId: value }, { accepted: ["identity", "identityId"] })), MALFORMED);
        assert.deepEqual(refusal(() => read({ identity_id: value }, { accepted: ["identity", "identity_id"] })), MALFORMED);
    }
});

test("check 6: unsupported identity-like spellings are refused, never ignored; a spelling the surface does not accept is unsupported", () => {
    const read = fn("readCreateSelector");
    for (const key of ["identityID", "identity-id", "Identity", "IDENTITY", "identityName", "identity_name", "logicalIdentity", "logical_identity", "logical-identity"]) {
        assert.deepEqual(refusal(() => read({ [key]: "as-me" })), MALFORMED, key);
    }
    // The default surface accepts identity only.
    assert.deepEqual(refusal(() => read({ identityId: "work" })), MALFORMED);
    assert.deepEqual(refusal(() => read({ identity_id: "work" }, { accepted: ["identity", "identityId"] })), MALFORMED);
    // Trusted in-process keys a caller names explicitly are not selectors.
    assert.deepEqual(read({ identityAccess: { sessionId: "p" }, identityBindContext: { surface: "sdk" } },
        { publicInput: false, ignoreKeys: ["identityAccess", "identityBindContext"] }), {});
});

test("check 4: two supported selectors are a conflict even when equal", () => {
    const read = fn("readCreateSelector");
    const accepted = ["identity", "identityId", "identity_id"];
    for (const raw of [{ identity: "a", identityId: "a" }, { identity: "a", identityId: "b" }, { identity: "a", identity_id: "a" }, { identityId: "a", identity_id: "a" }]) {
        assert.deepEqual(refusal(() => read(raw, { accepted })), MIXED, JSON.stringify(raw));
    }
});

test("check 1: a retired selector is refused whatever its value, before any other selector check", () => {
    const read = fn("readCreateSelector");
    for (const raw of [{ identityMode: "user" }, { identityMode: "default" }, { identityMode: "managed" }, { identityMode: undefined }, { identityMode: null },
        { identity_mode: "user" }, { identityMode: "user", identity: "as-me" }, { identityMode: "default", identity: "" }]) {
        assert.deepEqual(refusal(() => read(raw)), RETIRED, Object.keys(raw).join(","));
    }
});

test("check 2: an owner or credential override on public input is refused by presence, before stripping; trusted in-process input may carry owner", () => {
    const read = fn("readCreateSelector");
    for (const key of ["owner", "principal", "provider", "user", "subject", "token", "approval", "origin", "identityOwner", "credential", "runAs", "identityLabel", "identityBindContext", "bindContext"]) {
        assert.deepEqual(refusal(() => read({ identity: "as-me", [key]: undefined })), OVERRIDE, key);
        assert.deepEqual(refusal(() => read({ [key]: { provider: "p", subject: "s" } })), OVERRIDE, key);
    }
    assert.deepEqual(read({ owner: { provider: "p", subject: "s" }, identity: "as-me" }, { publicInput: false }), { identityId: "as-me" });
});

test("check 3: a child names no selector at all — even the parent's own, null or undefined — and gets the child refusal", () => {
    const read = fn("readCreateSelector");
    for (const raw of [{ identity: "as-me" }, { identity: undefined }, { identityId: "default" }, { identity_id: "x" }, { identityMode: "user" },
        { identity_mode: "default" }, { logicalIdentity: "as-me" }, { identityName: "x" }, { owner: { provider: "p", subject: "s" } }, { runAs: "x" }]) {
        assert.deepEqual(refusal(() => read(raw, { child: true })), CHILD, JSON.stringify(raw) ?? Object.keys(raw).join(","));
    }
    assert.deepEqual(read({ model: "m", prompt: "p" }, { child: true }), {});
    // Trusted in-process child options are not selectors.
    assert.deepEqual(read({ owner: { provider: "p", subject: "s" }, identityAccess: { sessionId: "x" } },
        { child: true, publicInput: false, ignoreKeys: ["identityAccess"] }), {});
});

test("check 0: a key repeated in the raw JSON text is a conflict, even with equal values (JSON.parse would keep the last one)", () => {
    const read = fn("readCreateSelector");
    const keys = fn("rawJsonTopLevelKeys");
    assert.deepEqual(keys('{"identity":"a","model":"m","identity":"a"}'), ["identity", "model", "identity"]);
    assert.deepEqual(keys(' { "a" : {"identity":1, "x":[1,{"identity":2}]}, "b\\u0022c":"}{", "identity" : null } '), ["a", "b\"c", "identity"]);
    assert.equal(keys("[1,2]"), null);
    assert.equal(keys("{not json"), null);
    for (const text of ['{"identity":"a","identity":"a"}', '{"identity":"a","identity":"b"}', '{"identityMode":"user","identityMode":"user"}',
        '{"owner":null,"owner":null}', '{"identityId":"a","identityId":"a"}']) {
        const raw = JSON.parse(text);
        assert.deepEqual(refusal(() => read(raw, { rawKeys: keys(text), accepted: ["identity", "identityId"] })), MIXED, text);
    }
    // A repeated ordinary key is not a selector concern.
    assert.deepEqual(read(JSON.parse('{"model":"a","model":"b","identity":"x"}'), { rawKeys: keys('{"model":"a","model":"b","identity":"x"}') }), { identityId: "x" });
});

test("the check order is fixed: 0 duplicates, then retired, then override, then conflict, then malformed, then unsupported", () => {
    const read = fn("readCreateSelector");
    const keys = fn("rawJsonTopLevelKeys");
    const text = '{"identityMode":"user","owner":1,"identity":"a","identity":"a"}';
    assert.deepEqual(refusal(() => read(JSON.parse(text), { rawKeys: keys(text) })), MIXED);
    assert.deepEqual(refusal(() => read({ identityMode: "user", owner: 1, identity: "a", identityId: "b" }, { accepted: ["identity", "identityId"] })), RETIRED);
    assert.deepEqual(refusal(() => read({ owner: 1, identity: "a", identityId: "b" }, { accepted: ["identity", "identityId"] })), OVERRIDE);
    assert.deepEqual(refusal(() => read({ identity: "BAD", identityId: "b" }, { accepted: ["identity", "identityId"] })), MIXED);
    assert.deepEqual(refusal(() => read({ identity: "BAD", identityName: "b" })), MALFORMED);
});

// ─── The paired operations (architect ruling 20:20Z): explicit names only on the named create; omission on the ordinary one ─────

const ORDINARY_OP = { status: 400, code: "IDENTITY_SELECTOR_INVALID", error: "The identity selector is not accepted on this operation.", fix: "Use the named create operation with identity." };

test("the ordinary create carries omission only: identity on it is refused by presence; identityId stays where accepted; retired and overrides refuse first", () => {
    const read = fn("readOrdinaryCreateSelector");
    assert.deepEqual(read({}), {});
    assert.deepEqual(read({ model: "m" }), {});
    assert.deepEqual(read({ identityId: "work" }), { identityId: "work" }, "deprecated identityId, where accepted today");
    for (const value of ["as-me", "default", undefined, null, ""]) {
        assert.deepEqual(refusal(() => read({ identity: value })), ORDINARY_OP, JSON.stringify(value) ?? "undefined");
    }
    assert.deepEqual(refusal(() => read({ identity: "a", identityId: "a" })), ORDINARY_OP, "identity on the ordinary op, whatever else");
    assert.deepEqual(refusal(() => read({ identityMode: "user", identity: "a" })), RETIRED);
    assert.deepEqual(refusal(() => read({ owner: null, identity: "a" })), OVERRIDE);
    assert.deepEqual(refusal(() => read({ identityId: "As-Me" })), MALFORMED);
    const keys = fn("rawJsonTopLevelKeys");
    const text = '{"identityId":"a","identityId":"b"}';
    assert.deepEqual(refusal(() => read(JSON.parse(text), keys(text))), MIXED);
});

test("the named create requires one identity name: missing, null, undefined, empty or malformed is refused; identityId with it is a conflict", () => {
    const read = fn("readNamedCreateSelector");
    assert.deepEqual(read({ identity: "as-me" }), { identityId: "as-me" });
    assert.deepEqual(read({ identity: "default" }), { identityId: "default" }, "an explicit 'default' is the literal name");
    for (const raw of [{}, { identity: undefined }, { identity: null }, { identity: "" }, { identity: "As-Me" }, { model: "m" }, { identityId: "as-me" }]) {
        assert.deepEqual(refusal(() => read(raw)), MALFORMED, JSON.stringify(raw));
    }
    assert.deepEqual(refusal(() => read({ identity: "a", identityId: "a" })), MIXED);
    assert.deepEqual(refusal(() => read({ identity: "a", identityMode: "user" })), RETIRED);
    assert.deepEqual(refusal(() => read({ identity: "a", owner: { provider: "p", subject: "s" } })), OVERRIDE);
});

test("rawJsonKeysAt reads the keys of a nested object in the raw text (an /api/rpc body's params), repeats included", () => {
    const at = fn("rawJsonKeysAt");
    const text = '{"method":"createSessionWithIdentity","params":{"identity":"a","model":"m","identity":"b"}}';
    assert.deepEqual(at(text, ["params"]), ["identity", "model", "identity"]);
    assert.deepEqual(at(text, []), ["method", "params"]);
    assert.equal(at(text, ["missing"]), null);
    assert.equal(at('{"params":[1]}', ["params"]), null);
});
