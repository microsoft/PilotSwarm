/**
 * ASME-DELEAK 3a-2, O2-only slice (plan 3a2-plan/plan.md rev 2, Security PLAN-PASS a4f4b841): a registration may declare
 * its session policy as one complete `policy.session` block. The key names live in one exported constant,
 * IDENTITY_POLICY_SESSION_KEYS. A partial block, an unknown key, a wrong type or a block that is not an object refuses at
 * registration (startup) with IDENTITY_REGISTRY_INVALID, naming the identity and the keys, never a value. No runtime
 * consumer reads the block in this slice; a registration without one is accepted as before.
 *
 * Run: node --test test/unit/identity-policy-session.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import * as sdk from "../../dist/index.js";

const { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry,
    resetIdentityRegistryForTests } = registry;

test.afterEach(() => resetIdentityRegistryForTests());

const KEYS = ["nativeSubagents", "customAgents", "fileHooks", "teardownResume", "skills", "workflowBinding", "agents"];
const COMPLETE = Object.freeze({ nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false,
    skills: "byName", workflowBinding: false, agents: "eligible" });
// A value no message may echo.
const MARK = "VALUE-MUST-NOT-APPEAR-7f3a";

function register(session, { id = "personal", withSession = true } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id, label: "Personal", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", ...(withSession ? { session } : {}) } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: {} });
}

function refusal(session, id = "personal") {
    try { register(session, { id }); } catch (error) { return error; }
    return null;
}

test("the session keys are one exported, frozen constant (an Architect rename is a one-line change)", () => {
    assert.deepEqual([...registry.IDENTITY_POLICY_SESSION_KEYS], KEYS);
    assert.equal(Object.isFrozen(registry.IDENTITY_POLICY_SESSION_KEYS), true);
    assert.equal(sdk.IDENTITY_POLICY_SESSION_KEYS, registry.IDENTITY_POLICY_SESSION_KEYS, "exported from the package entry");
});

test("a complete block registers and seals; so does a registration without one (no consumer in this slice)", () => {
    assert.ok(register(COMPLETE).get("personal"));
    assert.ok(register({ ...COMPLETE, nativeSubagents: true, customAgents: true, fileHooks: true, teardownResume: true,
        skills: "any", workflowBinding: true, agents: "any" }).get("personal"), "explicit regular values");
    assert.ok(register(undefined, { withSession: false }).get("personal"));
});

test("a partial block refuses at registration, naming the identity and every missing key", () => {
    for (const key of KEYS) {
        const { [key]: _omitted, ...partial } = COMPLETE;
        const error = refusal(partial);
        assert.equal(error?.code, "IDENTITY_REGISTRY_INVALID", `missing ${key}`);
        assert.match(error.message, /personal/, `missing ${key}: names the identity`);
        assert.match(error.message, new RegExp(`\\b${key}\\b`), `missing ${key}: names the key`);
    }
    const error = refusal({ nativeSubagents: false });
    assert.equal(error?.code, "IDENTITY_REGISTRY_INVALID");
    for (const key of KEYS.slice(1)) assert.match(error.message, new RegExp(`\\b${key}\\b`), `names missing ${key}`);
    assert.equal(refusal({})?.code, "IDENTITY_REGISTRY_INVALID", "an empty block is partial");
});

test("an unknown key or a wrong type refuses, naming identity and key only, never the value", () => {
    const unknown = refusal({ ...COMPLETE, nativeSubAgents: MARK });
    assert.equal(unknown?.code, "IDENTITY_REGISTRY_INVALID");
    assert.match(unknown.message, /nativeSubAgents/);
    assert.equal(unknown.message.includes(MARK), false);
    for (const key of KEYS) {
        const error = refusal({ ...COMPLETE, [key]: MARK });
        assert.equal(error?.code, "IDENTITY_REGISTRY_INVALID", `wrong type ${key}`);
        assert.match(error.message, /personal/);
        assert.match(error.message, new RegExp(`\\b${key}\\b`));
        assert.equal(error.message.includes(MARK), false, `${key}: the value is never echoed`);
    }
    for (const [key, bad] of [["skills", "all"], ["agents", "none"], ["nativeSubagents", "false"], ["workflowBinding", 0]]) {
        const error = refusal({ ...COMPLETE, [key]: bad });
        assert.equal(error?.code, "IDENTITY_REGISTRY_INVALID", `${key}=${JSON.stringify(bad)}`);
        assert.equal(error.message.includes(JSON.stringify(bad)), false, `${key}: no value in the message`);
    }
});

test("a block that is not an object refuses", () => {
    for (const bad of [null, [], "regular", true, 1]) {
        assert.equal(refusal(bad)?.code, "IDENTITY_REGISTRY_INVALID", JSON.stringify(bad));
    }
});
