/**
 * ASME-DELEAK commit 3a-2 (plan rev 2, Architect O1(a)+O3 ruling 03:49Z, Security ASME-3A2-1): the frozen per-identity
 * contract.
 *
 * - Declared contract: a complete `policy.session` block is the identity's session, as declared (regular included).
 * - Legacy contract (genuine omission): resolved once at seal. An owner-bound identity on the owner-token broker keeps
 *   today's restrictions; every other identity the regular session.
 * - Legacy precedence, both directions: a second ambient identity keeps its prior built-in allows (no BC15 loss); a
 *   legacy-restricted identity keeps every prior denial even when toolScopeOverrides lists it, deployment tools included.
 * - O1(a): a declared identity other than the default gets a stamp or denied built-in only by an exact-name override.
 * - Offer and call agree: what a legacy identity is not offered is refused at call, with today's codes.
 *
 * Run: node --test test/unit/identity-session-contract.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import * as policy from "../../dist/identity-tool-policy.js";
import { evaluateToolIdentity } from "../../dist/tool-identity-check.js";

const { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry,
    resetIdentityRegistryForTests, declareToolIdentity, toolIdentityDeclaration, validateToolIdentityDeclarations, identityRegistry } = registry;

const FLAGS = Object.freeze({ canvas: true, facts: true, canvasKv: true, canvasApps: true, workflows: true, delegatedApp: true });
const REGULAR = Object.freeze({ nativeSubagents: true, customAgents: true, fileHooks: true, teardownResume: true,
    skills: "any", workflowBinding: true, agents: "any" });
const RESTRICTED = Object.freeze({ nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false,
    skills: "byName", workflowBinding: false, agents: "eligible" });
// write_artifact and list_sessions are stamp-classed built-ins today; publish_agent_package is denied; ops_report is a
// deployment tool its worker registers as a stamp tool.
const BUILTINS = ["write_artifact", "list_sessions", "publish_agent_package", "draw_canvas"];
const BROAD = Object.freeze({ write_artifact: ["default", "svc", "as-me", "declared-me"], publish_agent_package: ["default", "as-me"],
    list_sessions: ["default", "as-me"] });

function setup({ overrides = BROAD, declaredSession = RESTRICTED } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    // A second ambient identity on the legacy contract: unrestricted today.
    registerIdentity({ id: "svc", label: "Service", provider: ambientProvider(), policy: { sharing: "allowed" } });
    // An owner-bound identity on the owner-token broker without policy.session: today's restrictions, frozen at seal.
    registerIdentity({ id: "as-me", label: "As me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    // The same shape, opted in to the declared contract.
    registerIdentity({ id: "declared-me", label: "Declared", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", session: declaredSession } });
    declareNoInteractionPolicy();
    policy.registerStampTool("ops_report");
    declareToolIdentity("tool:ops_report", { runAs: "inherit", visibleTo: ["default", "as-me", "declared-me"] });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({ builtins: BUILTINS, tools: ["ops_report"], toolScopeOverrides: overrides });
}
test.afterEach(() => resetIdentityRegistryForTests());

/** Whether `caller` may call `tool`: its route, then its exact-name row (built-in or deployment). */
function runs(tool, caller, binding = BUILTINS.includes(tool) ? `builtin:${tool}` : `tool:${tool}`) {
    const route = policy.identityToolRoute(tool, "root", FLAGS, caller);
    const refusal = policy.identityRouteRefusal(tool, route);
    if (refusal) return { ok: false, code: refusal.code };
    const decision = evaluateToolIdentity({ binding: toolIdentityDeclaration(binding), callerIdentityId: caller, tool });
    return decision.ok ? { ok: true } : { ok: false, code: decision.code };
}

test("seal freezes each identity's session contract: declared as declared, legacy from today's rule", () => {
    setup({ declaredSession: REGULAR });
    const reg = identityRegistry();
    assert.deepEqual({ ...reg.get("declared-me").session }, REGULAR, "an explicit regular block is accepted by intent");
    assert.equal(reg.get("declared-me").sessionContract, "declared");
    assert.equal(reg.get("declared-me").legacyRestricted, false);
    assert.deepEqual({ ...reg.get("as-me").session }, RESTRICTED, "owner-bound on the owner-token broker: today's restrictions");
    assert.equal(reg.get("as-me").sessionContract, "legacy");
    assert.equal(reg.get("as-me").legacyRestricted, true);
    for (const id of ["default", "svc"]) {
        assert.deepEqual({ ...reg.get(id).session }, REGULAR, `${id}: the regular session`);
        assert.equal(reg.get(id).legacyRestricted, false);
    }
    assert.ok(Object.isFrozen(reg.get("as-me").session) && Object.isFrozen(reg.get("declared-me").session));
    assert.deepEqual({ ...registry.REGULAR_SESSION_POLICY }, REGULAR);
    assert.deepEqual({ ...registry.LEGACY_RESTRICTED_SESSION_POLICY }, RESTRICTED);
});

test("legacy precedence: prior denials stay for a legacy-restricted identity under broad overrides, deployment tools included", () => {
    setup();
    assert.deepEqual(runs("write_artifact", "as-me"), { ok: false, code: "IDENTITY_USER_AUTH_UNAVAILABLE" });
    assert.deepEqual(runs("list_sessions", "as-me"), { ok: false, code: "IDENTITY_USER_AUTH_UNAVAILABLE" });
    assert.equal(runs("publish_agent_package", "as-me").ok, false);
    assert.equal(policy.identityToolRoute("publish_agent_package", "root", FLAGS, "as-me"), "refuse-denied");
    assert.deepEqual(runs("ops_report", "as-me"), { ok: false, code: "IDENTITY_USER_AUTH_UNAVAILABLE" },
        "a stamp-registered deployment tool listed for the identity stays refused");
    // A name no validation saw (registered later, or a typo) is refused too: the set is exact names.
    assert.equal(policy.identityToolRoute("late_tool", "root", FLAGS, "as-me"), "refuse-stamp");
    // What today's route ran for it still runs.
    assert.deepEqual(runs("draw_canvas", "as-me"), { ok: true });
});

test("legacy precedence: a second ambient identity keeps its prior built-in allows (no BC15 loss)", () => {
    setup({ overrides: null });
    for (const tool of ["write_artifact", "list_sessions", "publish_agent_package"]) {
        assert.ok(toolIdentityDeclaration(`builtin:${tool}`).visibleTo.includes("svc"), `${tool}: svc keeps it`);
        assert.ok(toolIdentityDeclaration(`builtin:${tool}`).visibleTo.includes("default"), `${tool}: the default keeps it`);
    }
});

test("O1(a): a declared identity gets a stamp or denied built-in only by an exact-name override; no class route", () => {
    setup({ overrides: null });
    for (const tool of ["write_artifact", "list_sessions", "publish_agent_package"]) {
        assert.ok(!toolIdentityDeclaration(`builtin:${tool}`).visibleTo.includes("declared-me"), `${tool}: not by default`);
        assert.deepEqual(runs(tool, "declared-me"), { ok: false, code: "TOOL_CALLER_DENIED" }, `${tool}: refused by its row`);
    }
    assert.ok(toolIdentityDeclaration("builtin:draw_canvas").visibleTo.includes("declared-me"), "an unrestricted built-in: every identity");
    setup();
    assert.deepEqual(runs("write_artifact", "declared-me"), { ok: true }, "the override names it exactly");
    assert.deepEqual(runs("ops_report", "declared-me"), { ok: true }, "a deployment tool: its row decides, not its class");
    assert.deepEqual(runs("list_sessions", "declared-me"), { ok: false, code: "TOOL_CALLER_DENIED" });
});

test("offer equals call: a legacy identity is not offered its denied names; a declared identity is offered exactly what it may call", () => {
    setup();
    // The session's effective offer: the policy's list, cut by the rows (SessionManager hides a tool whose row does not
    // admit the caller, IDENT-MANIFEST).
    const offered = (caller) => policy.identityToolPolicy([...BUILTINS, "ops_report"], "root", FLAGS, caller).filter((name) =>
        evaluateToolIdentity({ binding: toolIdentityDeclaration(BUILTINS.includes(name) ? `builtin:${name}` : `tool:${name}`),
            callerIdentityId: caller, tool: name }).ok);
    assert.ok(!offered("as-me").includes("publish_agent_package"));
    for (const name of offered("as-me")) {
        const route = policy.identityToolRoute(name, "root", FLAGS, "as-me");
        assert.notEqual(route, "refuse-denied", `${name}: offered, so not a policy denial at call`);
    }
    const declared = offered("declared-me");
    assert.ok(!declared.includes("publish_agent_package"), "its row does not list the declared identity");
    assert.ok(declared.includes("write_artifact") && declared.includes("ops_report"), "the rows that name it");
    for (const name of declared) assert.deepEqual(runs(name, "declared-me"), { ok: true }, `${name}: offered, so it runs`);
    for (const name of [...BUILTINS, "ops_report"].filter((n) => !declared.includes(n))) {
        assert.equal(runs(name, "declared-me").ok, false, `${name}: not offered, so refused at call`);
    }
});

test("an unknown or unresolved caller is refused every tool (fail closed)", () => {
    setup();
    for (const caller of [null, "", "nobody"]) {
        assert.equal(policy.identityToolRoute("draw_canvas", "root", FLAGS, caller), "refuse-stamp", String(caller));
    }
});

test("the frozen sets are compiled per validation, not read live: a later stamp registration does not widen or narrow them", () => {
    setup();
    const before = policy.identityToolRoute("draw_canvas", "root", FLAGS, "as-me");
    policy.registerStampTool("draw_canvas_late");
    assert.equal(policy.identityToolRoute("draw_canvas", "root", FLAGS, "as-me"), before);
    assert.equal(policy.identityToolRoute("draw_canvas_late", "root", FLAGS, "as-me"), "refuse-stamp");
});

// A shipping application's actual toolScopeOverrides (its reviewed list of built-ins visible to every identity): each name
// is listed for every registered identity, its owner-bound identity included.
const APP_VISIBLE_TO_ALL = Object.freeze([
    "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "write_artifact", "read_artifact", "list_artifacts",
    "show_artifact", "draw_canvas", "update_canvas", "read_canvas", "show_canvas", "bash", "view", "create", "edit", "grep",
    "glob", "task", "load_skill", "spawn_agent", "message_agent", "check_agents", "wait_for_agents", "complete_agent",
    "cancel_agent", "delete_agent", "stop_agent_turn", "read_agent_events", "context_health", "list_available_models",
    "set_session_model", "list_session_capabilities", "search_capabilities", "use_package", "regenerate_context",
    "regenerate_agent", "read_transcript_page", "enable_workflows", "spawn_workflow", "update_workflow", "read_workflow",
    "send_workflow_input", "workflow_definition", "complete_workflow_node", "child_workflows", "respond_session_request",
    "read_bash", "write_bash", "stop_bash", "list_bash", "rg", "apply_patch", "decide", "list_logical_identities",
]);

test("new SDK with an application that has not opted in: its actual overrides add back no tool today's route refuses for the legacy identity", () => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "as-me", label: "As me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    const overrides = Object.fromEntries(APP_VISIBLE_TO_ALL.map((name) => [name, ["default", "as-me"]]));
    validateToolIdentityDeclarations({ builtins: APP_VISIBLE_TO_ALL, tools: [], toolScopeOverrides: overrides });
    const excluded = [];
    for (const name of APP_VISIBLE_TO_ALL) {
        const today = policy.identityRouteRefusal(name, policy.identityToolRoute(name, "root", FLAGS));
        const now = runs(name, "as-me");
        if (today && ["IDENTITY_USER_AUTH_UNAVAILABLE", "IDENTITY_TOOL_DENIED"].includes(today.code)) {
            excluded.push(name);
            assert.deepEqual(now, { ok: false, code: today.code }, `${name}: listed by the override, still refused as today`);
        }
    }
    assert.ok(excluded.includes("write_artifact"), `the stamp-classed names the application lists are covered: ${excluded.join(", ")}`);
});

test("3c-only: a features block without policy.session keeps the legacy contract; the features apply on their own", () => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "as-me", label: "As me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", features: { facts: "on" } } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    const reg = identityRegistry();
    assert.equal(reg.get("as-me").sessionContract, "legacy");
    assert.equal(reg.get("as-me").legacyRestricted, true);
    assert.deepEqual({ ...reg.get("as-me").session }, RESTRICTED);
    assert.equal(reg.get("as-me").features.facts, "on", "the 3c feature is honored independently");
});

test("default only: the default identity gets the regular session and every built-in; no legacy set exists", () => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({ builtins: BUILTINS, tools: [], toolScopeOverrides: null });
    assert.deepEqual({ ...identityRegistry().get("default").session }, REGULAR);
    assert.equal(registry.legacyToolSet("default"), null);
    for (const tool of BUILTINS) assert.deepEqual([...toolIdentityDeclaration(`builtin:${tool}`).visibleTo], ["default"], tool);
    assert.deepEqual(runs("write_artifact", "default"), { ok: true });
});
