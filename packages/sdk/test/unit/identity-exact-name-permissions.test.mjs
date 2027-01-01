/**
 * ASME-DELEAK commit 3a-2 (plan 3a2-plan/plan.md; Q2, Q2-I1, BC12): no tool permission is decided by a credential class,
 * the provider kind or ownerBound. A call runs when the caller's exact identity name is in the tool's row (visibleTo);
 * otherwise it is refused, whatever the tool's class. Owner-token use stays provider behaviour.
 *
 * - BC12: the credential-class route (`refuse-stamp`, identity-tool-policy 355-356) is gone; the route of a tool depends
 *   on its feature group only, never on its class.
 * - Q2: two identities on the same provider (two owner-token brokers, two ambient) get different tools by exact name.
 * - Q2: an ambient identity literally named "user" gets no owner-only tool, no owner token and no privacy.
 * - Compatibility (ASME-3A2-1): the owner-bound identities below declare a complete `policy.session` block (the declared
 *   contract, here the regular values by explicit intent). A registration without the block keeps today's restrictions,
 *   frozen at seal (the legacy contract): its stamp-classed tools stay refused.
 *
 * Run: node --test test/unit/identity-exact-name-permissions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import * as policy from "../../dist/identity-tool-policy.js";
import { evaluateToolIdentity } from "../../dist/tool-identity-check.js";
import { identitySharingFor, ownerTokenPathPermits } from "../../dist/identity-sessions.js";

const { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry,
    resetIdentityRegistryForTests, declareToolIdentity, toolIdentityDeclaration, validateToolIdentityDeclarations } = registry;

const TOOLS = ["report_x", "report_y", "owner_mail", "cluster_ops", "legacy_report"];
const FLAGS = Object.freeze({ canvas: true, facts: true, canvasKv: true, canvasApps: true, workflows: true, delegatedApp: true });
const IDS = ["default", "user", "svc", "personal", "personal-2"];
// The declared contract with the regular values, every 3a-2 key present (plan rev 2).
const REGULAR_SESSION = Object.freeze({ nativeSubagents: true, customAgents: true, fileHooks: true, teardownResume: true,
    skills: "any", workflowBinding: true, agents: "any" });

function setup() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    // An ambient identity literally named "user": not owner-bound, no owner token, no privacy.
    registerIdentity({ id: "user", label: "Unrelated user", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerIdentity({ id: "svc", label: "Service", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerIdentity({ id: "personal", label: "Personal", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", session: REGULAR_SESSION } });
    registerIdentity({ id: "personal-2", label: "Personal two", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", session: REGULAR_SESSION } });
    // On the legacy contract (no policy.session block): today's restrictions, frozen at seal.
    registerIdentity({ id: "legacy", label: "Legacy owner", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    // Exact-name rows: the only grant. Same provider, different tools.
    declareToolIdentity("tool:report_x", { runAs: "inherit", visibleTo: ["personal", "svc"] });
    declareToolIdentity("tool:report_y", { runAs: "inherit", visibleTo: ["personal-2", "default"] });
    declareToolIdentity("tool:owner_mail", { runAs: "inherit", visibleTo: ["personal"] });
    declareToolIdentity("tool:cluster_ops", { runAs: "default", visibleTo: ["default"] });
    declareToolIdentity("tool:legacy_report", { runAs: "inherit", visibleTo: ["legacy", "personal"] });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({ builtins: [], tools: TOOLS });
}
test.beforeEach(setup);
test.afterEach(() => resetIdentityRegistryForTests());

/** Whether a call of `tool` by `caller` runs: its route (feature groups only) and the caller's exact-name row. */
function runs(tool, caller) {
    const route = policy.identityToolRoute(tool, "root", FLAGS, caller);
    const refusal = policy.identityRouteRefusal(tool, route);
    if (refusal) return { ok: false, code: refusal.code, route };
    const decision = evaluateToolIdentity({ binding: toolIdentityDeclaration(`tool:${tool}`), callerIdentityId: caller, tool });
    return decision.ok ? { ok: true } : { ok: false, code: decision.code };
}

test("BC12: no route refuses by credential class; an unclassified deployment tool and a stamp-classed name route by feature group only", () => {
    for (const name of [...TOOLS, "list_sessions", "write_artifact", "load_agent"]) {
        assert.notEqual(policy.identityToolRoute(name, "root", FLAGS, "personal"), "refuse-stamp", `${name}: no class route for a declared identity`);
        assert.notEqual(policy.identityToolRoute(name, "sub-agent", FLAGS, "personal"), "refuse-stamp", `${name}: no class route for a declared identity (sub-agent)`);
    }
});

test("Q2: two owner-token-broker identities get different tools by exact name; two ambient identities too", () => {
    const expect = {
        report_x: ["personal", "svc"],
        report_y: ["default", "personal-2"],
        owner_mail: ["personal"],
        cluster_ops: ["default"],
    };
    for (const [tool, allowed] of Object.entries(expect)) {
        for (const id of IDS) {
            const got = runs(tool, id);
            if (allowed.includes(id)) assert.deepEqual(got, { ok: true }, `${id} runs ${tool}`);
            else assert.deepEqual(got, { ok: false, code: "TOOL_CALLER_DENIED" }, `${id} is refused ${tool} by its row, not by a class`);
        }
    }
});

test("Q2: an ambient identity named 'user' gets no owner-only tool, no owner token and no privacy", () => {
    assert.deepEqual(runs("owner_mail", "user"), { ok: false, code: "TOOL_CALLER_DENIED" });
    assert.equal(identitySharingFor("user", null, "ambient"), "allowed");
    assert.equal(identitySharingFor("personal", null, "owner-token-broker"), "private");
    const party = (identityId, binding) => ({ identityMode: null, identityId, binding, principal: { provider: "entra", subject: "oid-alice" }, rootSessionId: "r1" });
    // The owner-token path is the pinned provider's behaviour: never for an ambient "user", whatever its name says.
    assert.equal(ownerTokenPathPermits(party("user", "ambient"), party("user", "ambient")), false);
});

test("compatibility: a registration without policy.session keeps today's class refusal for its exact name; a declared one does not", () => {
    // legacy_report is unclassified (stamp today) and listed for both: the legacy identity is still refused, the declared one runs.
    const legacy = runs("legacy_report", "legacy");
    assert.equal(legacy.ok, false);
    assert.equal(legacy.code, "IDENTITY_USER_AUTH_UNAVAILABLE", "legacy contract: today's refusal, frozen at seal");
    assert.deepEqual(runs("legacy_report", "personal"), { ok: true });
});
