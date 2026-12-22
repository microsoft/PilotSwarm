/**
 * A user-only MCP server (`identityContexts: ["user"]`, `identityContextsVersion: 2`, with a `credentialTarget`, such as
 * Work IQ) is reachable from a
 * Run-as-me session only, through the identity relay. A session that runs as the deployment (a cluster root, its
 * sub-agents, a cluster Workflow's agent step) never lists it and every call to it is refused, also a call that names
 * the server without it being offered. Without the relay the server is dropped: it never starts with the worker's
 * credentials.
 *
 * Run: node --test test/unit/mcp-user-only.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { validateAgentPackageDir } from "../../dist/agent-package-format.js";
import { IDENTITY_MCP_RELAY_SOCKET_ENV, IDENTITY_MCP_RELAY_TICKET_ENV } from "../../dist/identity-mcp-relay.js";
import { declareRunAsMeToolAccess, declareTestMcpMethods, identityRegistryFor, publishTestMcpCatalog } from "../helpers/identity-registry.mjs";
import { cliMcpView } from "../helpers/mcp-launch.mjs";

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const USER_ONLY = { type: "stdio", command: "node", args: ["./mcp/workiq-proxy.mjs"], tools: ["ask"] };
const CLUSTER = { type: "http", url: "https://mcp.example.com/cluster", tools: ["read"] };

const ROWS = {
    "id-root": { mode: "user", root: "id-root" },
    "m-root": { mode: "default", root: "m-root" },
    "m-child": { mode: "default", root: "m-root", parent: "m-root" },
};
const OWNER = { provider: "test", subject: "alice" };
const catalog = {
    // The MCP caller is the row's bound name under its built-in provider pin (bindingOf), never its mode.
    getSessionIdentity: async (id) => ROWS[id] ? { mode: ROWS[id].mode, provider: ROWS[id].mode === "user" ? "test" : null,
        subject: ROWS[id].mode === "user" ? "alice" : null, rootSessionId: ROWS[id].root,
        identity: ROWS[id].mode, binding: ROWS[id].mode === "user" ? "owner-token-broker" : "ambient" } : null,
    getSession: async (id) => ROWS[id] ? { sessionId: id, owner: OWNER, state: "running", status: "running", isSystem: false,
        ...(ROWS[id].parent ? { parentSessionId: ROWS[id].parent } : {}) } : null,
};

function relayFixture({ fail = false } = {}) {
    const opened = [];
    return {
        opened,
        host: {
            dir: "/tmp/relay",
            open: async (request) => {
                opened.push(request);
                if (fail) throw Object.assign(new Error("the relay is closed"), { code: "IDENTITY_RELAY_TARGET_INVALID" });
                return { socketPath: `/tmp/relay/${request.server}.sock`, ticket: `ticket-${opened.length}` };
            },
            closeSession() {},
            closeAll() {},
        },
    };
}

function managerFixture(t, { relay } = {}) {
    identityRegistryFor(t, true);
    declareRunAsMeToolAccess({ mcpServers: { wiq: ["ask"] } });
    // The cluster server's one method: the deployment identity only (its identity context keeps it off "me" sessions).
    declareTestMcpMethods({ cluster: { read: { visibleTo: ["default"], runAs: "inherit" } } });
    const home = tmp("ps-useronly-home-");
    const configs = [];
    publishTestMcpCatalog({ wiq: USER_ONLY, cluster: CLUSTER }, { wiq: "workiq" });
    const manager = new SessionManager(undefined, null, {
        baseMcpServers: { wiq: USER_ONLY, cluster: CLUSTER },
        mcpIdentityContexts: new Map([["wiq", new Set(["user"])]]),
        mcpCredentialTargets: new Map([["wiq", "workiq"]]),
        ...(relay ? { identityMcpRelay: () => relay } : {}),
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        // What each CLI server stands for (a STDIO server reaches the CLI as the host shim with a ticket).
        configs.push({ ...config, ...(config.mcpServers ? { mcpServers: cliMcpView(manager, config.mcpServers) } : {}) });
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

const rejected = (decision) => /reject|denied/.test(String(decision?.kind));

for (const sessionId of ["m-root", "m-child"]) {
    test(`a cluster session (${sessionId}) does not list the user-only server and every call to it is refused`, async (t) => {
        const { relay } = { relay: relayFixture().host };
        const { manager, configs } = managerFixture(t, { relay });
        await manager.getOrCreate(sessionId, { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        assert.deepEqual(Object.keys(config.mcpServers ?? {}), ["cluster"]);
        assert.equal(JSON.stringify(config.mcpServers).includes(IDENTITY_MCP_RELAY_TICKET_ENV), false);
        for (const request of [
            { kind: "mcp", serverName: "wiq", toolName: "ask" },
            { kind: "mcp", serverName: "wiq", toolName: "anything" },
        ]) {
            const decision = await config.onPermissionRequest(request, { sessionId });
            assert.ok(rejected(decision), `${JSON.stringify(request)} -> ${JSON.stringify(decision)}`);
            assert.match(String(decision.feedback ?? ""), /identity context/);
        }
        const ok = await config.onPermissionRequest({ kind: "mcp", serverName: "cluster", toolName: "read" }, { sessionId });
        assert.equal(rejected(ok), false, "a cluster server stays callable");
    });
}

test("a Run-as-me session lists the user-only server with the relay socket and a ticket only", async (t) => {
    const relay = relayFixture();
    const { manager, configs } = managerFixture(t, { relay: relay.host });
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.deepEqual(Object.keys(config.mcpServers ?? {}), ["wiq"]);
    assert.deepEqual(Object.keys(config.mcpServers.wiq.env).sort(), [IDENTITY_MCP_RELAY_SOCKET_ENV, IDENTITY_MCP_RELAY_TICKET_ENV].sort());
    assert.deepEqual(relay.opened.map((r) => [r.server, r.credentialTarget]), [["wiq", "workiq"]]);
});

test("no fallback: without the relay, or when it does not open, the user-only server is dropped", async (t) => {
    const none = managerFixture(t);
    await none.manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.deepEqual(Object.keys(none.configs.at(-1).mcpServers ?? {}), []);

    const failing = relayFixture({ fail: true });
    const closed = managerFixture(t, { relay: failing.host });
    await closed.manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(failing.opened.length, 1);
    assert.deepEqual(Object.keys(closed.configs.at(-1).mcpServers ?? {}), [], "never started without the relay env");
});

test("a cluster Workflow's agent step is not offered the user-only server", async (t) => {
    const { manager } = managerFixture(t, { relay: relayFixture().host });
    manager.setToolRegistry(new Map());
    const node = { id: "step", type: "agent", invoke: { prompt: "Fixture." } };
    const cluster = await manager.describeWorkflowAgentTools(node, null, "m-root", null);
    assert.equal(cluster.offered.some((name) => name.startsWith("wiq-")), false, cluster.offered.join(","));
    const child = await manager.describeWorkflowAgentTools(node, null, "m-child", null);
    assert.equal(child.offered.some((name) => name.startsWith("wiq-")), false, child.offered.join(","));
    const asMe = await manager.describeWorkflowAgentTools(node, null, "id-root", null);
    assert.ok(asMe.offered.includes("wiq-ask"), asMe.offered.join(","));
});

test("a package .mcp.json cannot re-add the user-only server under another identity context", async (t) => {
    identityRegistryFor(t, true);
    const dir = tmp("ps-useronly-pkg-");
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "pkg", version: "1.0.0", description: "p" }));
    for (const contexts of [["default"], ["default", "user"]]) {
        fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ wiq: { ...USER_ONLY, identityContexts: contexts, identityContextsVersion: 2 } }));
        const result = await validateAgentPackageDir(dir, { skipSyntaxCheck: true });
        assert.equal(result.errors.some((e) => e.code === "mcp_identity_contexts_forbidden"), false, JSON.stringify(result.errors));
    }

    const base = tmp("ps-useronly-deploy-");
    fs.writeFileSync(path.join(base, "plugin.json"), JSON.stringify({ name: "deploy", version: "1.0.0" }));
    fs.writeFileSync(path.join(base, ".mcp.json"), JSON.stringify({
        wiq: { ...USER_ONLY, identityContexts: ["user"], identityContextsVersion: 2, credentialTarget: "workiq" }, cluster: CLUSTER,
    }));
    const worker = new PilotSwarmWorker({ sessionStateDir: path.join(tmp("ps-useronly-state-"), "s"), pluginDirs: [base],
        workerNodeId: "test-useronly" });
    for (const [label, cfg] of [["field", { ...USER_ONLY, identityContexts: ["default"], identityContextsVersion: 2 }], ["plain", { ...USER_ONLY }]]) {
        fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ wiq: cfg }));
        worker._packageDirOwners = new Map([[path.resolve(dir), { packageId: "p1", scope: "shared", owner: null }]]);
        worker._resetLoadedPluginState();
        worker.config.pluginDirs = [base, dir];
        worker._loadPlugins();
        const contexts = worker.sessionManager.workerDefaults.mcpIdentityContexts;
        assert.deepEqual([...contexts.get("wiq")], ["user"], label);
        assert.equal(worker.sessionManager.workerDefaults.mcpCredentialTargets.get("wiq"), "workiq", label);
        assert.deepEqual(worker._loadedMcpServers.wiq.args, USER_ONLY.args, label);
    }
});
