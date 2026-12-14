/**
 * runAsMeEligibility: an agent may run as you only if every tool and MCP server it declares is supported as you.
 *
 * Run: node --test test/unit/identity-eligibility.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { runAsMeEligibility, runAsMeBlockerSummary } from "../../dist/identity-eligibility.js";
import { registerDelegatedTool } from "../../dist/identity-tool-policy.js";

registerDelegatedTool("example_rest_as_user");
const FLAGS = { canvas: false, facts: false, workflows: false, delegatedApp: true, relay: true };
const CATALOG = {
    userapi: { identityContexts: ["me"], allowedAgents: ["assistant", "userapi-reader"], credentialTarget: "userapi" },
    wiki: { identityContexts: ["cluster", "me"] },
    clusterOnly: { allowedAgents: ["assistant"] },
    defaultUser: { identityContexts: ["me"], default: true },
};
const opts = (over = {}) => ({ catalog: CATALOG, flags: FLAGS, ...over });

test("Generic and an agent with no tool list and no servers are eligible", () => {
    assert.deepEqual(runAsMeEligibility(null, opts()), { eligible: true, blockers: [], warnings: [] });
    assert.equal(runAsMeEligibility({ name: "plain" }, opts()).eligible, true);
});

test("an agent whose tools and servers are all supported as you is eligible", () => {
    const out = runAsMeEligibility({ name: "userapi-reader", tools: ["spawn_agent", "load_skill", "example_rest_as_user"], mcpServers: ["userapi", "wiki"] }, opts());
    assert.deepEqual(out, { eligible: true, blockers: [], warnings: [] });
});

test("each unsupported tool and server is a blocker with its reason", () => {
    const out = runAsMeEligibility({ name: "assistant", tools: ["create_work_pod", "read_facts", "canvas_kv", "spawn_agent"],
        mcpServers: ["userapi", "clusterOnly", "missing"] }, opts());
    assert.equal(out.eligible, false);
    assert.deepEqual(out.blockers, [
        { kind: "tool", name: "create_work_pod", reason: "uses the cluster identity" },
        { kind: "tool", name: "read_facts", reason: "the fact store is off as you" },
        { kind: "tool", name: "canvas_kv", reason: "not available as you: shared canvas state is written by every viewer of a canvas, not only the signed-in user" },
        { kind: "mcp", name: "clusterOnly", reason: "serves the cluster identity only" },
    ]);
    assert.deepEqual(out.warnings, ["MCP server missing is not in the deployment catalog"]);
    assert.equal(runAsMeBlockerSummary(out.blockers), "Off as you: create_work_pod (uses the cluster identity), "
        + "read_facts (the fact store is off as you), canvas_kv (not available as you: shared canvas state is written by every viewer "
        + "of a canvas, not only the signed-in user), and 1 more");
});

test("a user-token server is a blocker for an agent outside allowedAgents, or when user tokens are off", () => {
    assert.deepEqual(runAsMeEligibility({ name: "analyst", mcpServers: ["userapi"] }, opts()).blockers,
        [{ kind: "mcp", name: "userapi", reason: "restricted to other agents" }]);
    const off = { ...FLAGS, delegatedApp: false, relay: false };
    assert.deepEqual(runAsMeEligibility({ name: "assistant", tools: ["example_rest_as_user"], mcpServers: ["userapi"] }, opts({ flags: off })).blockers, [
        { kind: "tool", name: "example_rest_as_user", reason: "acts as you, but user tokens are off on this deployment" },
        { kind: "mcp", name: "userapi", reason: "needs user tokens, which are off on this deployment" },
    ]);
});

test("inherited default servers count; deployment flags open canvases and Workflows", () => {
    const def = { ...CATALOG, defaultCluster: { default: true } };
    assert.deepEqual(runAsMeEligibility({ name: "a", inheritDefaultMcpServers: true }, opts({ catalog: def })).blockers,
        [{ kind: "mcp", name: "defaultCluster", reason: "serves the cluster identity only" }]);
    const withFlags = { ...FLAGS, canvas: true, workflows: true };
    assert.equal(runAsMeEligibility({ name: "a", tools: ["draw_canvas", "spawn_workflow"] }, opts({ flags: withFlags })).eligible, true);
    assert.equal(runAsMeEligibility({ name: "a", tools: ["draw_canvas", "spawn_workflow"] }, opts()).eligible, false);
});

test("a replacement source decides instead of the static one", () => {
    const calls = [];
    const source = {
        tool: (name, agent) => { calls.push(["tool", name, agent.name]); return name === "create_work_pod" ? { ok: true } : { ok: false, reason: "not granted to you" }; },
        mcp: (server) => { calls.push(["mcp", server]); return { ok: true }; },
    };
    const out = runAsMeEligibility({ name: "assistant", tools: ["create_work_pod", "load_skill"], mcpServers: ["clusterOnly"] }, opts({ source }));
    assert.deepEqual(out.blockers, [{ kind: "tool", name: "load_skill", reason: "not granted to you" }]);
    assert.deepEqual(calls, [["tool", "create_work_pod", "assistant"], ["tool", "load_skill", "assistant"], ["mcp", "clusterOnly"]]);
});
