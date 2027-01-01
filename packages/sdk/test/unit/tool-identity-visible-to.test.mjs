/**
 * IDENT-MANIFEST step 1: one declaration shape { runAs: "inherit" | <registered id>, visibleTo?: [ids] } and one rule.
 * - visibleTo lists the callers; an absent list expands, explicitly, to every configured identity when the declarations
 *   are validated; a present [] admits nobody, the default identity included.
 * - Admission is caller membership only: a listed caller X runs as Y = X (inherit) or as the declared identity, even when
 *   Y itself is not a listed caller. No pairs, no "none" executor, no implicit grant.
 * - The retired shape is refused before anything is installed: callableFrom (renamed visibleTo), the two mixed,
 *   runAs "none" or "exact:...", allowedPairs, and malformed lists.
 *
 * Run: node --test test/unit/tool-identity-visible-to.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import * as check from "../../dist/tool-identity-check.js";

const { registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    declareToolIdentity, toolIdentityDeclaration, validateToolIdentityDeclarations } = registry;

const TOOLS = ["alpha", "beta", "gamma", "closed"];
const IDS = ["default", "reader", "writer"];

function setup({ declare = () => {}, tools = TOOLS, ids = IDS } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: ids[0], label: ids[0], provider: ambientProvider(), default: true });
    for (const id of ids.slice(1)) registerIdentity({ id, label: id, provider: ambientProvider() });
    declareNoInteractionPolicy();
    declare();
    sealIdentityRegistry({ env: {} });
    return validateToolIdentityDeclarations({ builtins: [], tools });
}

const decide = (binding, caller) => {
    const result = check.evaluateToolIdentity({ binding: toolIdentityDeclaration(binding), callerIdentityId: caller });
    return result.ok ? { ok: true, runAs: result.runAsIdentityId } : { ok: false, code: result.code };
};
const refusedInvalid = (fn, pattern) => assert.throws(fn, (error) => {
    assert.equal(error.code, "IDENTITY_REGISTRY_INVALID", error.message);
    assert.match(error.message, pattern);
    return true;
});

test("T1.1/T1.2: the new shape is accepted; an absent visibleTo expands to every configured identity, a third one included", () => {
    const effective = setup({ declare: () => {
        declareToolIdentity("tool:alpha", { runAs: "inherit", visibleTo: ["reader"] });
        declareToolIdentity("tool:beta", { runAs: "inherit" });
        declareToolIdentity("tool:gamma", { runAs: "writer" });
    } });
    assert.deepEqual([...effective.get("tool:alpha").visibleTo], ["reader"]);
    assert.deepEqual([...effective.get("tool:beta").visibleTo].sort(), [...IDS].sort(), "omitted = every configured identity");
    assert.deepEqual([...effective.get("tool:gamma").visibleTo].sort(), [...IDS].sort());
    for (const caller of IDS) assert.deepEqual(decide("tool:beta", caller), { ok: true, runAs: caller });
    assert.equal(Object.hasOwn(effective.get("tool:beta"), "callableFrom"), false, "no callableFrom on an effective row");
    assert.equal(Object.hasOwn(effective.get("tool:beta"), "allowedPairs"), false, "no pairs on an effective row");
});

test("T1.3: visibleTo [] admits nobody, the default identity included, and stays [] after validation", () => {
    const effective = setup({ declare: () => declareToolIdentity("tool:closed", { runAs: "default", visibleTo: [] }) });
    assert.deepEqual([...effective.get("tool:closed").visibleTo], []);
    assert.deepEqual(JSON.parse(JSON.stringify(toolIdentityDeclaration("tool:closed"))).visibleTo, [], "serialized as []");
    for (const caller of IDS) assert.deepEqual(decide("tool:closed", caller), { ok: false, code: "TOOL_CALLER_DENIED" });
});

test("T1.4: the retired shape and malformed rows are refused before anything is installed", () => {
    setup();
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    refusedInvalid(() => declareToolIdentity("tool:alpha", { callableFrom: ["reader"], runAs: "inherit" }), /callableFrom was renamed visibleTo/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { callableFrom: ["reader"], visibleTo: ["reader"], runAs: "inherit" }),
        /callableFrom was renamed visibleTo/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["reader"], runAs: "none" }), /runAs "none" is not/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["reader"], runAs: "exact:inherit" }), /runAs "exact:inherit" is not/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["reader"], runAs: "reader", allowedPairs: [["reader", "reader"]] }),
        /unknown field allowedPairs/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["reader"], runAs: "inherit", disabled: true }), /unknown field disabled/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: null, runAs: "inherit" }), /visibleTo must be an array/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: "*", runAs: "inherit" }), /visibleTo must be an array/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["*"], runAs: "inherit" }), /is not an identity id/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["reader", "reader"], runAs: "inherit" }), /twice/);
    refusedInvalid(() => declareToolIdentity("tool:alpha", { visibleTo: ["reader"] }), /runAs is missing/);
    assert.equal(toolIdentityDeclaration("tool:alpha"), null, "nothing was installed");
});

test("T1.4c: the ids inherit and none are reserved, so the runAs selector stays unambiguous", () => {
    for (const id of ["inherit", "none"]) {
        resetIdentityRegistryForTests();
        assert.throws(() => registerIdentity({ id, label: id, provider: ambientProvider() }), /reserved/, `${id} is reserved`);
    }
    resetIdentityRegistryForTests();
});

test("T1.4b: an unregistered id fails validation, naming the binding and the id; nothing is installed", () => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "default", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    declareToolIdentity("tool:alpha", { runAs: "ghost", visibleTo: ["phantom"] });
    sealIdentityRegistry({ env: {} });
    refusedInvalid(() => validateToolIdentityDeclarations({ builtins: [], tools: TOOLS }), /tool:alpha: names unregistered identities: phantom, ghost/);
});

test("T1.5: a listed caller runs as the declared identity even when that identity is not listed; the unlisted one is refused", () => {
    setup({ declare: () => declareToolIdentity("tool:alpha", { runAs: "writer", visibleTo: ["reader"] }) });
    assert.deepEqual(decide("tool:alpha", "reader"), { ok: true, runAs: "writer" }, "no pair needed");
    assert.deepEqual(decide("tool:alpha", "writer"), { ok: false, code: "TOOL_CALLER_DENIED" }, "the executor is not a caller");
    assert.deepEqual(decide("tool:alpha", "default"), { ok: false, code: "TOOL_CALLER_DENIED" });
});

test("T1.6: restricted inherit admits only its listed callers, each as itself; a third registered identity is refused", () => {
    setup({ declare: () => declareToolIdentity("tool:alpha", { runAs: "inherit", visibleTo: ["default", "reader"] }) });
    assert.deepEqual(decide("tool:alpha", "default"), { ok: true, runAs: "default" });
    assert.deepEqual(decide("tool:alpha", "reader"), { ok: true, runAs: "reader" });
    assert.deepEqual(decide("tool:alpha", "writer"), { ok: false, code: "TOOL_CALLER_DENIED" });
});

test("T1.7: an admitted call always names its executor (there is no credential-free null executor)", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:alpha", { runAs: "inherit" });
        declareToolIdentity("tool:beta", { runAs: "default" });
    } });
    for (const binding of ["tool:alpha", "tool:beta"]) {
        for (const caller of IDS) {
            const result = check.evaluateToolIdentity({ binding: toolIdentityDeclaration(binding), callerIdentityId: caller });
            assert.equal(result.ok, true);
            assert.equal(typeof result.runAsIdentityId, "string", `${binding}/${caller}: ${result.runAsIdentityId}`);
        }
    }
});

test("T1.8: validation runs again on reload; a failed reload keeps the last valid rows and lists", () => {
    setup({ declare: () => declareToolIdentity("tool:alpha", { runAs: "inherit", visibleTo: ["reader"] }) });
    const first = toolIdentityDeclaration("tool:alpha");
    assert.throws(() => validateToolIdentityDeclarations({ builtins: [], tools: TOOLS, toolScopeOverrides: { nope: ["reader"] } }),
        /IDENTITY_REGISTRY_INVALID/);
    assert.deepEqual(JSON.parse(JSON.stringify(toolIdentityDeclaration("tool:alpha"))), JSON.parse(JSON.stringify(first)), "unchanged");
    const again = validateToolIdentityDeclarations({ builtins: [], tools: TOOLS });
    assert.deepEqual([...again.get("tool:alpha").visibleTo], ["reader"]);
});

test("a retained handler rechecks live visibility and caller authority without trusting invocation claims", async (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    const calls = [];
    let caller = "reader";
    let lookupError = false;
    let lookups = 0;
    const tool = registry.declareBuiltinToolIdentities({
        name: "write_artifact",
        handler: async (args, invocation) => {
            calls.push({ args: structuredClone(args), caller: invocation.callerIdentityId, executor: invocation.runAsIdentityId });
            return "handled";
        },
    });
    const setVisibility = visibleTo => validateToolIdentityDeclarations({
        builtins: ["write_artifact"], tools: [], toolScopeOverrides: { write_artifact: visibleTo },
    });
    setVisibility(["reader"]);
    const [guarded] = check.guardToolIdentityHandlers([tool], { resolveCaller: async () => {
        lookups++;
        if (lookupError) throw new Error("caller lookup unavailable");
        return caller;
    } });
    const args = { callerIdentityId: "writer", runAsIdentityId: "writer" };
    const originalArgs = structuredClone(args);
    const invocation = { callerIdentityId: "writer", runAsIdentityId: "writer" };
    assert.equal(await guarded.handler(args, invocation), "handled");
    assert.deepEqual(calls, [{ args: originalArgs, caller: "reader", executor: "default" }]);
    assert.deepEqual(invocation, { callerIdentityId: "writer", runAsIdentityId: "writer" }, "input claims are not mutated");

    setVisibility([]);
    const denied = await guarded.handler(args, invocation);
    assert.equal(denied.code, "TOOL_CALLER_DENIED");
    assert.equal(denied.resultType, "failure");
    assert.equal(calls.length, 1, "the retained handler cannot use its earlier admission");

    setVisibility(["reader"]);
    assert.equal(await guarded.handler(args, invocation), "handled", "the same handler sees restored access");
    const admittedClaims = { callerIdentityId: "reader", runAsIdentityId: "default" };
    caller = "writer";
    assert.equal((await guarded.handler(admittedClaims, admittedClaims)).code, "TOOL_CALLER_DENIED");
    caller = "ghost";
    assert.equal((await guarded.handler(admittedClaims, admittedClaims)).code, "IDENTITY_LOOKUP_UNAVAILABLE");
    caller = "reader";
    lookupError = true;
    assert.equal((await guarded.handler(admittedClaims, admittedClaims)).code, "IDENTITY_LOOKUP_UNAVAILABLE");
    assert.equal(calls.length, 2, "denied, unknown or failed caller lookup cannot gain access from an admitted identity claim");
    lookupError = false;
    assert.equal(await guarded.handler(args, invocation), "handled");
    assert.equal(lookups, 7, "every invocation resolves authority again");
    assert.deepEqual(args, originalArgs, "the guard leaves the caller's arguments unchanged");
    assert.deepEqual(calls.map(({ caller, executor }) => [caller, executor]),
        [["reader", "default"], ["reader", "default"], ["reader", "default"]]);
});

test("a retained handler observes revocation while its caller lookup is in flight", async (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const tool = registry.declareBuiltinToolIdentities({
        name: "write_artifact",
        handler: async (_args, invocation) => {
            calls.push([invocation.callerIdentityId, invocation.runAsIdentityId]);
            return "handled";
        },
    });
    const setVisibility = visibleTo => validateToolIdentityDeclarations({
        builtins: ["write_artifact"], tools: [], toolScopeOverrides: { write_artifact: visibleTo },
    });
    setVisibility(["reader"]);
    const [guarded] = check.guardToolIdentityHandlers([tool], { resolveCaller: async () => {
        entered.resolve();
        await release.promise;
        return "reader";
    } });
    const pending = guarded.handler({}, { callerIdentityId: "reader", runAsIdentityId: "default" });
    const settled = pending.then(value => ({ value }), error => ({ error }));
    try {
        await entered.promise;
        setVisibility([]);
    } finally {
        release.resolve();
    }
    const result = await settled;
    assert.ifError(result.error);
    assert.equal(result.value.code, "TOOL_CALLER_DENIED");
    assert.equal(result.value.resultType, "failure");
    assert.deepEqual(calls, [], "policy must be read after asynchronous caller lookup, before dispatch");

    setVisibility(["reader"]);
    assert.equal(await guarded.handler({}, {}), "handled", "a later admitted call still works");
    assert.deepEqual(calls, [["reader", "default"]]);
});
