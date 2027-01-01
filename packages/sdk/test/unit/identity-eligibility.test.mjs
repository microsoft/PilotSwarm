/**
 * runAsMeEligibility: an agent may run as you only if every tool and MCP server it declares is supported as you.
 *
 * Run: node --test test/unit/identity-eligibility.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { runAsMeEligibility, runAsMeBlockerSummary, buildRunAsMeEligibilitySnapshot, runAsMeEligibilityFromSnapshot, runAsMeCopyKey, runAsMeWorkerFence, publishIdentityEligibility } from "../../dist/identity-eligibility.js";
import { registerDelegatedTool } from "../../dist/identity-tool-policy.js";
import { declareTestMcpMethods, registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

registerDelegatedTool("example_rest_as_user");
registerRunAsMeIdentities();
const method = (visibleTo) => ({ read: { visibleTo, runAs: "inherit" } });
declareTestMcpMethods({ userapi: method(["user"]), wiki: method(["default", "user"]), clusterOnly: method(["default"]), defaultUser: method(["user"]) });
const FLAGS = { canvas: false, facts: false, canvasKv: false, canvasApps: false, workflows: false, delegatedApp: true, relay: true };
const CATALOG = {
    userapi: { allowedAgents: ["assistant", "userapi-reader"], credentialTarget: "userapi" },
    wiki: {},
    clusterOnly: { allowedAgents: ["assistant"] },
    defaultUser: { default: true },
};
const opts = (over = {}) => ({ catalog: CATALOG, flags: FLAGS, identityIds: ["user"], ...over });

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
        { kind: "tool", name: "create_work_pod", reason: "uses the deployment's own credentials" },
        { kind: "tool", name: "read_facts", reason: "the fact store is off for this identity" },
        { kind: "tool", name: "canvas_kv", reason: "canvas KV is off for this identity on this deployment" },
        { kind: "mcp", name: "clusterOnly", reason: "does not serve this identity" },
    ]);
    assert.deepEqual(out.warnings, ["MCP server missing is not in the deployment catalog"]);
    assert.equal(runAsMeBlockerSummary(out.blockers), "Off for this identity: create_work_pod (uses the deployment's own credentials), "
        + "read_facts (the fact store is off for this identity), canvas_kv (canvas KV is off for this identity on this deployment), and 1 more");
});

test("a user-token server is a blocker for an agent outside allowedAgents, or when user tokens are off", () => {
    assert.deepEqual(runAsMeEligibility({ name: "analyst", mcpServers: ["userapi"] }, opts()).blockers,
        [{ kind: "mcp", name: "userapi", reason: "restricted to other agents" }]);
    const off = { ...FLAGS, delegatedApp: false, relay: false };
    assert.deepEqual(runAsMeEligibility({ name: "assistant", tools: ["example_rest_as_user"], mcpServers: ["userapi"] }, opts({ flags: off })).blockers, [
        { kind: "tool", name: "example_rest_as_user", reason: "uses your sign-in, but user tokens are off on this deployment" },
        { kind: "mcp", name: "userapi", reason: "needs user tokens, which are off on this deployment" },
    ]);
});

test("inherited default servers count; deployment flags open canvases and Workflows", () => {
    const def = { ...CATALOG, defaultCluster: { default: true } };
    assert.deepEqual(runAsMeEligibility({ name: "a", inheritDefaultMcpServers: true }, opts({ catalog: def })).blockers,
        [{ kind: "mcp", name: "defaultCluster", reason: "does not serve this identity" }]);
    const withFlags = { ...FLAGS, canvas: true, workflows: true };
    assert.equal(runAsMeEligibility({ name: "a", tools: ["draw_canvas", "spawn_workflow"] }, opts({ flags: withFlags })).eligible, true);
    assert.equal(runAsMeEligibility({ name: "a", tools: ["draw_canvas", "spawn_workflow"] }, opts()).eligible, false);
});

test("a replacement source decides instead of the static one", () => {
    const calls = [];
    const source = {
        toolSupported: (name, ctx) => { calls.push(["tool", name, ctx.agent.name, ctx.context]); return name === "create_work_pod" ? { ok: true } : { ok: false, reason: "not granted to you" }; },
        mcpSupported: (server) => { calls.push(["mcp", server]); return { ok: true }; },
    };
    const out = runAsMeEligibility({ name: "assistant", tools: ["create_work_pod", "load_skill"], mcpServers: ["clusterOnly"] }, opts({ source }));
    assert.deepEqual(out.blockers, [{ kind: "tool", name: "load_skill", reason: "not granted to you" }]);
    assert.deepEqual(calls, [["tool", "create_work_pod", "assistant", "root"], ["tool", "load_skill", "assistant", "root"], ["mcp", "clusterOnly"]]);
});

test("a resolved server the deployment catalog does not hold (a package's own server) is a blocker; an absent reference is a warning", () => {
    const out = runAsMeEligibility({ name: "pkg-reader", packageId: "p1", packageScope: "shared", mcpServers: ["localdb", "gone"],
        resolvedMcpServers: ["localdb"] }, opts());
    assert.equal(out.eligible, false);
    assert.deepEqual(out.blockers, [{ kind: "mcp", name: "localdb", reason: "a package server, which never runs with this identity" }]);
    assert.deepEqual(out.warnings, ["MCP server gone is not in the deployment catalog"]);
});

test("the snapshot keys each copy on its own: a deployment copy and package copies of one name never mix", () => {
    const meta = { workerVersion: "0.0.0-test", computedAt: "2026-12-14T00:00:00.000Z" };
    const agents = [{ name: "reader", mcpServers: ["wiki"] }, { name: "assistant", tools: ["create_work_pod"] },
        { name: "reader", packageId: "p1", packageScope: "user", tools: ["read_facts"] }];
    const snap = buildRunAsMeEligibilitySnapshot(agents, opts(), meta);
    assert.equal(snap.schema, 2);
    assert.deepEqual(Object.keys(snap.agents).sort(), ["deployment:assistant", "deployment:reader", "package:p1:reader"]);
    assert.deepEqual(snap.agents["deployment:reader"], { eligible: true, unsupported: [] });
    assert.deepEqual(snap.agents["package:p1:reader"], { eligible: false, unsupported: [{ kind: "tool", name: "read_facts", reason: "the fact store is off for this identity" }] });
    assert.equal(runAsMeCopyKey({ name: "reader" }), "deployment:reader");
    assert.equal(runAsMeCopyKey({ name: "reader", packageId: "p1" }), "package:p1:reader");
    assert.equal(snap.catalogHash, buildRunAsMeEligibilitySnapshot([...agents].reverse(), opts(), meta).catalogHash, "order does not change the hash");
    assert.notEqual(snap.catalogHash, buildRunAsMeEligibilitySnapshot(agents, opts({ flags: { ...FLAGS, facts: true } }), meta).catalogHash);
});

test("reading the snapshot fails closed: no snapshot, an older schema, a bad one, or an unlisted copy is not eligible", () => {
    const snap = buildRunAsMeEligibilitySnapshot([{ name: "reader", mcpServers: ["wiki"] }, { name: "assistant", tools: ["create_work_pod"] }],
        opts(), { workerVersion: "t", computedAt: "t" });
    assert.deepEqual(runAsMeEligibilityFromSnapshot(snap, "deployment:reader"), { eligible: true, unsupported: [], reason: null });
    const blocked = runAsMeEligibilityFromSnapshot(snap, "deployment:assistant");
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, "Off for this identity: create_work_pod (uses the deployment's own credentials)");
    for (const bad of [null, undefined, {}, { schema: 1, agents: { "deployment:reader": { eligible: true, unsupported: [] } } }, "x"]) {
        assert.equal(runAsMeEligibilityFromSnapshot(bad, "deployment:reader").eligible, false);
    }
    for (const key of ["deployment:unknown", "__proto__", null]) {
        const out = runAsMeEligibilityFromSnapshot(snap, key);
        assert.equal(out.eligible, false);
        assert.equal(out.reason, "Whether this identity can use this agent is not known", "a hidden or unknown agent reads the same");
    }
});

test("the worker fence: every live worker must run the Run-as-me agent check; draining and stale workers do not count", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    const at = (s) => new Date(now.getTime() - s * 1000);
    const w = (id, phase, ago, info) => ({ workerNodeId: id, phase, updatedAt: at(ago), info });
    const ok = runAsMeWorkerFence([w("new-1", "ready", 5, { runAsMeAgentCheck: 1 }), w("old-gone", "ready", 600, {}),
        w("old-draining", "draining", 5, {})], { now });
    assert.deepEqual(ok, { ok: true, reason: null, blockingWorkers: [] });
    const mixed = runAsMeWorkerFence([w("new-1", "ready", 5, { runAsMeAgentCheck: 1 }), w("old-1", "ready", 5, { sdkVersion: "0.8.25" }),
        w("old-2", "starting", 5, { runAsMeAgentCheck: 0 })], { now });
    assert.equal(mixed.ok, false);
    assert.equal(mixed.reason, "A worker that cannot check this identity is still serving. Try again after the rollout finishes.");
    assert.deepEqual(mixed.blockingWorkers, ["old-1", "old-2"]);
    assert.equal(runAsMeWorkerFence([], { now }).ok, false, "no live worker: nothing can check");
    assert.equal(runAsMeWorkerFence(null, { now }).ok, false);
});

test("a failed eligibility publish logs only a fixed warning: no store error text reaches the logs", async () => {
    const WARNING = "[PilotSwarm] identity eligibility was not published";
    const snapshot = buildRunAsMeEligibilitySnapshot([], opts(), { workerVersion: "t", computedAt: "now" });
    // Built at run time so the fake credential field is not a literal "name=value" pair in the source.
    const credentialField = ["pass", "word"].join("");
    const failures = [
        { name: "an Error whose message carries a credential", marker: "SENTINEL-ERR-123", fail: () => Promise.reject(new Error(`${credentialField}=SENTINEL-ERR-123`)) },
        { name: "a thrown string", marker: "SENTINEL-STR-456", fail: async () => { throw "SENTINEL-STR-456"; } },
    ];
    const methods = ["warn", "error", "log", "info", "debug"];
    for (const { name, marker, fail } of failures) {
        const captured = [];
        const saved = methods.map((m) => console[m]);
        for (const m of methods) console[m] = (...args) => { captured.push({ method: m, text: args.map(String).join(" ") }); };
        let result;
        try {
            result = await publishIdentityEligibility({ write: fail }, snapshot);
        } finally {
            methods.forEach((m, i) => { console[m] = saved[i]; });
        }
        assert.equal(result, false, `${name}: not published`);
        for (const { text } of captured) assert.equal(text.includes(marker), false, `${name}: the store error text must not be logged`);
        assert.deepEqual(captured, [{ method: "warn", text: WARNING }], `${name}: exactly the fixed warning`);
    }
});

test("the snapshot answers for one exact identity, and only the combined answer when it has no per-identity part", () => {
    const agents = [{ name: "assistant", tools: ["read_facts"] }];
    const narrow = opts({ flags: { ...FLAGS, facts: false } });
    const wide = opts({ flags: { ...FLAGS, facts: true } });
    const snap = buildRunAsMeEligibilitySnapshot(agents, narrow, { workerVersion: "t", computedAt: "now" }, { mine: wide, other: narrow });
    const ask = (s, id) => runAsMeEligibilityFromSnapshot(s, "deployment:assistant", id).eligible;
    assert.deepEqual([ask(snap), ask(snap, "mine"), ask(snap, "other"), ask(snap, "unknown")], [false, true, false, false]);
    const { identities: _dropped, ...older } = snap;
    assert.equal(ask(older, "mine"), false, "an older worker's snapshot is not widened");
    for (const identities of [null, [], "x", { mine: null }, { mine: [] }, {}]) assert.equal(ask({ ...snap, agents: { "deployment:assistant": { eligible: true, unsupported: [] } }, identities }, "mine"), false, JSON.stringify(identities));
    const now = new Date();
    const fence = (...checks) => runAsMeWorkerFence(checks.map((runAsMeAgentCheck, i) => ({ workerNodeId: `w${i}`, phase: "ready", updatedAt: now, info: { runAsMeAgentCheck } })), { now });
    assert.deepEqual([fence(2, 2).exact, fence(1, 2).exact, fence(1, 2).ok, fence(0, 2).ok], [true, undefined, true, false]);
});
