/**
 * Which sessions may use an MCP server: the ones whose identity a method of the server is visible to (its rows' visibleTo).
 * The session, the Workflow tool check and the agent-step capture apply the same filter.
 *
 * Run: node --test test/unit/mcp-server-identities.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { declareRunAsMeToolAccess, declareTestMcpMethods, identityRegistryFor, publishTestMcpCatalog } from "../helpers/identity-registry.mjs";

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const BOTH = { type: "http", url: "https://mcp.example.com/both", tools: ["*"] };
const CLUSTER = { type: "http", url: "https://mcp.example.com/cluster", tools: ["*"] };
const ME = { type: "http", url: "https://mcp.example.com/me", tools: ["ask"] };

// ─── Sessions ────────────────────────────────────────────────────

const ROWS = { "id-root": "user", "m-root": "default" };
const OWNER = { provider: "test", subject: "alice" };
const catalog = {
    getSessionIdentity: async (id) => ROWS[id] ? { mode: ROWS[id], provider: ROWS[id] === "user" ? "test" : null,
        subject: ROWS[id] === "user" ? "alice" : null, rootSessionId: id,
        identity: ROWS[id], binding: ROWS[id] === "user" ? "owner-token-broker" : "ambient" } : null,
    getSession: async (id) => ROWS[id] ? { sessionId: id, owner: OWNER, state: "running", status: "running", isSystem: false } : null,
};

function managerFixture(t) {
    identityRegistryFor(t, true);
    declareRunAsMeToolAccess({ mcpServers: { both: ["lookup"] } });
    declareTestMcpMethods({ cluster: { read: { visibleTo: ["default"], runAs: "inherit" } }, me: { ask: { visibleTo: ["user"], runAs: "inherit" } } });
    const home = tmp("ps-idctx-home-");
    const configs = [];
    publishTestMcpCatalog({ both: BOTH, cluster: CLUSTER, me: ME });
    const manager = new SessionManager(undefined, null, {
        baseMcpServers: { both: BOTH, cluster: CLUSTER, me: ME },
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c),
        deleteSession: async () => {} });
    manager.setSessionCatalog(catalog);
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

test("a Run-as-me session keeps only the me servers and may call their tools", async (t) => {
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.deepEqual(Object.keys(config.mcpServers ?? {}).sort(), ["both", "me"]);
    assert.ok(config.availableTools.includes("mcp:*"), "MCP tools of the kept servers are offered");
    const approve = await config.onPermissionRequest({ kind: "mcp", serverName: "me", toolName: "ask" }, { sessionId: "id-root" });
    assert.doesNotMatch(String(approve?.kind), /reject|denied/);
    for (const request of [{ kind: "mcp", serverName: "cluster", toolName: "x" }, { kind: "mcp", serverName: "me", toolName: "other" }]) {
        const decision = await config.onPermissionRequest(request, { sessionId: "id-root" });
        assert.match(String(decision?.kind), /reject|denied/, JSON.stringify(request));
    }
});

test("a cluster session keeps only the cluster servers", async (t) => {
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("m-root", { toolNames: [] }, { turnIndex: 0 });
    assert.deepEqual(Object.keys(configs.at(-1).mcpServers ?? {}).sort(), ["both", "cluster"]);
});

test("the agent-step capture applies the same filter as the session", async (t) => {
    const { manager } = makeOfferManager(t);
    const node = { id: "step", type: "agent", invoke: { prompt: "Fixture." } };
    const asMe = await manager.describeWorkflowAgentTools(node, null, "id-root", null);
    assert.ok(asMe.offered.includes("me-ask"), asMe.offered.join(","));
    assert.equal(asMe.offered.some((name) => name.startsWith("cluster-")), false);
    const cluster = await manager.describeWorkflowAgentTools(node, null, "m-root", null);
    assert.ok(cluster.offered.includes("cluster-read"), cluster.offered.join(","));
    assert.equal(cluster.offered.includes("me-ask"), false);

    // One server with a method for each identity: a step is offered only its caller's.
    declareTestMcpMethods({ mixed: { read: { visibleTo: ["default", "user"], runAs: "inherit" }, write: { visibleTo: ["default"], runAs: "inherit" } } });
    manager.workerDefaults.baseMcpServers = { mixed: { ...CLUSTER, tools: ["read", "write"] } };
    const offered = async (id) => (await manager.describeWorkflowAgentTools(node, null, id, null)).offered.filter((name) => name.startsWith("mixed-"));
    assert.deepEqual(await offered("id-root"), ["mixed-read"]);
    assert.deepEqual(await offered("m-root"), ["mixed-read", "mixed-write"]);
    manager.workerDefaults.baseMcpServers = { mixed: { ...CLUSTER, tools: ["*", "write"] } };
    assert.deepEqual(await offered("id-root"), [], "a name next to the wildcard is filtered too");
});

function makeOfferManager(t) {
    const { manager } = managerFixture(t);
    manager.workerDefaults.baseMcpServers = { cluster: { ...CLUSTER, tools: ["read"] }, me: ME };
    manager.setToolRegistry(new Map());
    return { manager };
}
