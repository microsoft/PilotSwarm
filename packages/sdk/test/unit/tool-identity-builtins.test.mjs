/**
 * IDENT-MANIFEST step 2: built-ins and the converged per-call rule.
 * - PilotSwarm synthesizes rows for its own registered built-ins only (its tools and the Copilot CLI built-ins, the CLI
 *   agent tools read_agent, list_agents and write_agent included): runAs default, visibleTo every configured identity.
 *   A deployment's toolScopeOverrides replaces a whole list (Q3: the CLI agent tools too).
 * - A deployment tool without a declaration has no grant: it is refused for every caller, the default identity
 *   included (TOOL_UNDECLARED), and its handler never runs.
 * - No identity-only shell exclusion (Q1): the CLI shell and file tools run normally in a Run-as-me session, while the
 *   service-credential refusal keeps everything else it refused (the artifact tools, task, web_fetch; E2 dropped).
 *
 * Run: node --test test/unit/tool-identity-builtins.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import * as check from "../../dist/tool-identity-check.js";
import * as policy from "../../dist/identity-tool-policy.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";

const { registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    toolIdentityDeclaration, validateToolIdentityDeclarations } = registry;

const IDS = ["default", "reader", "third"];
const CLI_AGENT_TOOLS = ["read_agent", "list_agents", "write_agent"];
const SHELL = ["bash", "read_bash", "write_bash", "stop_bash", "list_bash", "view", "create", "edit", "grep", "rg", "glob", "apply_patch"];

function setup(overrides) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    for (const id of IDS.slice(1)) registerIdentity({ id, label: id, provider: ambientProvider() });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    const builtins = [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
    validateToolIdentityDeclarations({ builtins, tools: ["example"], mcpServers: [], toolScopeOverrides: overrides });
}
const hook = (toolName, caller) => {
    const result = check.toolIdentityHookDecision({ toolName, callerIdentityId: caller });
    return result && (result.ok ? { ok: true, runAs: result.runAsIdentityId } : { ok: false, code: result.code });
};

test("T2.1: every PilotSwarm and CLI built-in is visible to every configured identity and runs as default", () => {
    setup();
    for (const name of ["store_fact", "list_sessions", "write_artifact", "bash", "view", "task", ...CLI_AGENT_TOOLS]) {
        const row = toolIdentityDeclaration(`builtin:${name}`);
        assert.ok(row, `${name} has a row`);
        assert.deepEqual([...row.visibleTo].sort(), [...IDS].sort(), `${name}: visible to all configured`);
        assert.deepEqual({ ...row.runAs }, { kind: "exact", id: "default" }, `${name}: runs as default`);
    }
    for (const caller of IDS) {
        assert.deepEqual(hook("bash", caller), { ok: true, runAs: "default" }, `${caller} -> bash`);
        assert.deepEqual(hook("read_agent", caller), { ok: true, runAs: "default" }, `${caller} -> read_agent`);
    }
});

test("T2.1b (Q3): read_agent, list_agents and write_agent are ordinary overridable CLI built-ins; [default] admits only default", () => {
    setup(Object.fromEntries(CLI_AGENT_TOOLS.map((name) => [name, ["default"]])));
    for (const name of CLI_AGENT_TOOLS) {
        assert.deepEqual(hook(name, "default"), { ok: true, runAs: "default" }, name);
        assert.deepEqual(hook(name, "reader"), { ok: false, code: "TOOL_CALLER_DENIED" }, name);
        assert.equal(toolIdentityDeclaration(`builtin:${name}`).source, "override");
    }
});

test("T2.6: a deployment tool without a declaration is refused for every caller, default included, before its handler", async () => {
    setup();
    for (const caller of IDS) {
        const calls = [];
        const [guarded] = check.guardToolIdentityHandlers([{ name: "example", handler: async () => { calls.push(caller); return "ran"; } }],
            { resolveCaller: async () => caller });
        const out = await guarded.handler({}, {});
        assert.equal(out?.code, "TOOL_UNDECLARED", `${caller}: ${JSON.stringify(out)}`);
        assert.deepEqual(calls, [], `${caller}: no handler call`);
    }
});

test("T2.5 (Q1): the CLI shell and file tools run normally as you; the service-credential refusal keeps the rest", () => {
    const flags = { canvas: true, facts: true, workflows: true, delegatedApp: true };
    for (const name of SHELL) {
        assert.notEqual(policy.toolCredentialClass(name), "stamp", `${name} is not a stamp tool`);
        for (const context of ["root", "sub-agent", "workflow-agent-step"]) {
            assert.equal(policy.identityToolRoute(name, context, flags), "run", `${name} runs in ${context}`);
        }
    }
    // E2 dropped: no new access through this change.
    for (const name of ["write_artifact", "read_artifact", "list_artifacts", "show_artifact", "task", "web_fetch", "list_sessions"]) {
        assert.equal(policy.identityToolRoute(name, "root", flags), "refuse-stamp", `${name} stays refused as you`);
    }
});

test("T2.9: the worker's inventory report lists registered tools without a row and rows that name no registered tool; built-ins are not listed", () => {
    setup();
    registry.declareToolIdentity("tool:example", { runAs: "inherit" });
    registry.declareToolIdentity("tool:example_gone", { runAs: "default", visibleTo: ["default"] });
    const builtin = registry.declareBuiltinToolIdentities({ name: "store_fact" });
    const report = registry.toolIdentityInventoryReport([{ name: "example" }, { name: "example_plain" }, { name: "zz_other" }, builtin, null, { name: 3 }]);
    assert.deepEqual(report, { undeclared: ["example_plain", "zz_other"], unknownRows: ["tool:example_gone"] });
});
