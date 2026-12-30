/**
 * An MCP method that a sandbox serves takes the identity row of its method ("mcp:<server>/<method>"), as on the worker, and
 * never a deployment tool's row of the same name.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    ambientProvider, declareMcpToolIdentities, declareNoInteractionPolicy, declareToolIdentity, ownerTokenBrokerProvider, registerIdentity,
    resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../dist/identity-registry.js";
import { evaluateToolIdentity, markMcpToolOrigin, toolIdentityBinding } from "../../dist/tool-identity-check.js";

function registry(t, methods) {
    resetIdentityRegistryForTests();
    t.after(() => resetIdentityRegistryForTests());
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "other", label: "Other", provider: ambientProvider() });
    registerIdentity({ id: "mine", label: "Mine", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    declareMcpToolIdentities({ tickets: { tools: methods } });
    declareToolIdentity("tool:tickets-hidden", { runAs: "inherit" });
    sealIdentityRegistry();
}
const proxy = (method) => markMcpToolOrigin({ name: `tickets-${method}`, handler: async () => `ran ${method}` }, { server: "tickets", tool: method });
const verdict = (tool, callerIdentityId) => {
    const binding = toolIdentityBinding(tool);
    return evaluateToolIdentity({ binding, callerIdentityId, tool: tool.name, undeclared: binding === null }).code ?? "ok";
};

test("the row of the method decides, also for a copy of the tool; a deployment row of the same name does not count", (t) => {
    registry(t, { lookup: { runAs: "inherit", visibleTo: ["default"] }, all: { runAs: "inherit" } });
    assert.deepEqual([verdict(proxy("lookup"), "default"), verdict({ ...proxy("lookup") }, "default"), verdict(proxy("lookup"), "other")], ["ok", "ok", "TOOL_CALLER_DENIED"]);
    assert.equal(verdict(proxy("hidden"), "default"), "TOOL_UNDECLARED");
    assert.equal(verdict({ name: "tickets-lookup", handler: async () => "" }, "default"), "TOOL_UNDECLARED", "without its origin it is a deployment tool");
    assert.deepEqual([verdict(proxy("all"), "other"), verdict(proxy("all"), "mine")], ["ok", "TOOL_CALLER_DENIED"], "a sandbox holds no owner's token");
});
