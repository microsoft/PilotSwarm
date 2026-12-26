/**
 * `identityContexts` — which sessions may use a deployment MCP server.
 *
 * A deployment `.mcp.json` entry names the identity contexts it serves: "cluster" (a session that runs as the
 * deployment) and "me" (a Run-as-me session). A missing field means ["cluster"]. Any other value refuses the catalog.
 * A package `.mcp.json` may not carry the field. The session, the Workflow tool check and the agent-step capture
 * apply the same filter.
 *
 * Run: node --test test/unit/mcp-identity-contexts.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as mcpLoader from "../../dist/mcp-loader.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { SessionManager } from "../../dist/session-manager.js";
import { validateAgentPackageDir } from "../../dist/agent-package-format.js";
import { declareRunAsMeToolAccess, declareTestMcpMethods, identityRegistryFor, publishTestMcpCatalog } from "../helpers/identity-registry.mjs";

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writePlugin(name, mcp) {
    const dir = tmp(`ps-idctx-${name}-`);
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify(mcp, null, 2));
    return dir;
}
const buildWorker = (pluginDirs) => new PilotSwarmWorker({
    sessionStateDir: path.join(tmp("ps-idctx-state-"), "session-state"), pluginDirs, workerNodeId: "test-idctx",
});

const BOTH = { type: "http", url: "https://mcp.example.com/both", tools: ["*"], identityContexts: ["default", "user"], identityContextsVersion: 2 };
const CLUSTER = { type: "http", url: "https://mcp.example.com/cluster", tools: ["*"] };
const ME = { type: "http", url: "https://mcp.example.com/me", tools: ["ask"], identityContexts: ["user"], identityContextsVersion: 2 };
// The registry facts the loader reads, as the usual test registry ({ default ambient, user owner-token-broker }) gives them.
const REGISTRY = { ids: ["default", "user"], defaultId: "default" };

test("a missing field means cluster only; a known list is kept", () => {
    const v = mcpLoader.MCP_IDENTITY_CONTEXTS_VERSION;
    assert.deepEqual([...mcpLoader.mcpServerIdentities("x", {}, REGISTRY)], ["default"]);
    assert.deepEqual([...mcpLoader.mcpServerIdentities("x", { identityContexts: ["default", "user"], identityContextsVersion: v }, REGISTRY)].sort(),
        ["default", "user"]);
    assert.deepEqual([...mcpLoader.mcpServerIdentities("x", { identityContexts: ["user"], identityContextsVersion: v }, REGISTRY)], ["user"]);
});

test("an unknown, empty or malformed value is refused with a clear error", () => {
    for (const bad of [["bogus"], [], "user", ["user", 1], null, ["me"]]) {
        assert.throws(() => mcpLoader.mcpServerIdentities("srv", { identityContexts: bad, identityContextsVersion: 2 }, REGISTRY),
            /MCP server "srv".*identityContexts/,
            JSON.stringify(bad));
    }
});

test("the filter keeps only the servers that serve the context", () => {
    const servers = { both: BOTH, cluster: CLUSTER, me: ME };
    const members = new Map([["both", new Set(["default", "user"])], ["me", new Set(["user"])]]);
    const serving = (id) => Object.keys(servers).filter((name) => mcpLoader.mcpServerServesIdentity(members, name, id, REGISTRY.defaultId)).sort();
    assert.deepEqual(serving("user"), ["both", "me"]);
    assert.deepEqual(serving("default"), ["both", "cluster"]);
});

test("the worker reads the field, strips it before the CLI, and fails closed on an unknown value", (t) => {
    identityRegistryFor(t, true);
    const worker = buildWorker([writePlugin("deploy", { both: BOTH, cluster: CLUSTER, me: ME })]);
    const map = worker.sessionManager.workerDefaults.mcpIdentityContexts;
    assert.deepEqual([...map.get("both")].sort(), ["default", "user"]);
    assert.deepEqual([...map.get("me")], ["user"]);
    assert.deepEqual([...(map.get("cluster") ?? ["default"])], ["default"], "a missing field is the cluster default");
    for (const cfg of Object.values(worker._loadedMcpServers)) assert.equal("identityContexts" in cfg, false);
    assert.throws(() => buildWorker([writePlugin("bad", { bad: { ...CLUSTER, identityContexts: ["everyone"], identityContextsVersion: 2 } })]),
        /MCP server "bad".*identityContexts/);
});

test("a package .mcp.json with identityContexts is accepted but cannot alter deployment identity policy", async () => {
    const dir = tmp("ps-idctx-pkg-");
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "pkg", version: "1.0.0", description: "p" }));
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ "pkg-mcp": { ...ME } }));
    const result = await validateAgentPackageDir(dir, { skipSyntaxCheck: true });
    assert.equal(result.errors.some((e) => e.code === "mcp_identity_contexts_forbidden"), false, JSON.stringify(result.errors));

    const base = writePlugin("deploy", { cluster: CLUSTER });
    const worker = buildWorker([base]);
    worker._packageDirOwners = new Map([[path.resolve(dir), { packageId: "p1", scope: "shared", owner: null }]]);
    worker._resetLoadedPluginState();
    worker.config.pluginDirs = [base, dir];
    worker._loadPlugins();
    assert.equal(Object.hasOwn(worker._loadedMcpServers, "pkg-mcp"), true,
        "ordinary deployments retain a package server and strip identity-only metadata");
    assert.equal("identityContexts" in worker._loadedMcpServers["pkg-mcp"], false);
});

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
    declareRunAsMeToolAccess({ mcpServers: { both: ["lookup"], me: ["ask"] } });
    // The cluster server's method: the deployment identity only (its identity context keeps it off "me" sessions anyway).
    declareTestMcpMethods({ cluster: { read: { visibleTo: ["default"], runAs: "inherit" } } });
    const home = tmp("ps-idctx-home-");
    const configs = [];
    publishTestMcpCatalog({ both: BOTH, cluster: CLUSTER, me: ME });
    const manager = new SessionManager(undefined, null, {
        baseMcpServers: { both: BOTH, cluster: CLUSTER, me: ME },
        mcpIdentityContexts: new Map([["both", new Set(["default", "user"])], ["me", new Set(["user"])]]),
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
});

function makeOfferManager(t) {
    const { manager } = managerFixture(t);
    manager.workerDefaults.baseMcpServers = { cluster: { ...CLUSTER, tools: ["read"] }, me: ME };
    manager.setToolRegistry(new Map());
    return { manager };
}
