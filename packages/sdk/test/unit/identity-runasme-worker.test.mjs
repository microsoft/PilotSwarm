/**
 * Run-as-me eligibility as the worker computes it.
 *
 * The worker judges each agent copy on the MCP servers it actually resolves, including the servers an installed
 * package ships itself: such a server never runs as you, so the copy is not eligible, and the root or child bound to it
 * is refused before any model session or relay opens. A declared reference the worker dropped as absent stays a
 * warning. A deployment agent named namespace:name (as a spawned child stores it) is found.
 *
 * Run: node --test test/unit/identity-runasme-worker.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { SessionManager } from "../../dist/session-manager.js";
import { IdentitySessionError, IDENTITY_SESSION_DENIED } from "../../dist/identity-sessions.js";

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function plugin(name, { mcp, agents }) {
    const dir = tmp(`ps-raw-${name}-`);
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
    if (mcp) fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify(mcp, null, 2));
    fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
    for (const [file, fm] of agents) fs.writeFileSync(path.join(dir, "agents", file), `---\n${fm}\n---\n\nYou are a test agent.\n`);
    return dir;
}

function withIdentity(t) {
    const before = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "1";
    t.after(() => { if (before === undefined) delete process.env.PILOTSWARM_IDENTITY_SESSIONS; else process.env.PILOTSWARM_IDENTITY_SESSIONS = before; });
}

function workerWithPackage() {
    const base = plugin("app", {
        mcp: { wiki: { type: "http", url: "https://wiki.example.com/mcp", tools: ["*"], identityContexts: ["cluster", "me"] } },
        agents: [["reader.agent.md", "schemaVersion: 2\nversion: 1.0.0\nname: reader\nmcpServers: [wiki, gone]"]],
    });
    const pkg = plugin("pkgx", {
        mcp: { localdb: { type: "stdio", command: "node", args: ["localdb.mjs"], tools: ["*"] } },
        agents: [["pkg-reader.agent.md", "schemaVersion: 2\nversion: 1.0.0\nname: pkg-reader\nmcpServers: [localdb]"]],
    });
    const stateDir = tmp("ps-raw-state-");
    const worker = new PilotSwarmWorker({ sessionStateDir: path.join(stateDir, "session-state"), pluginDirs: [base], workerNodeId: "test-raw" });
    // Install the package the way refreshAgentPackages does: provenance, reset, extend pluginDirs, reload.
    worker._packageDirOwners = new Map([[path.resolve(pkg), { packageId: "pkg-x", scope: "shared", owner: null }]]);
    worker._resetLoadedPluginState();
    worker.config.pluginDirs = [base, pkg];
    worker._loadPlugins();
    return worker;
}

test("a package copy that resolves its own cluster-only server is not eligible; an absent reference is only a warning", (t) => {
    withIdentity(t);
    const worker = workerWithPackage();
    assert.deepEqual(worker.runAsMeAgentEligibility({ name: "pkg-reader", packageId: "pkg-x" }), {
        eligible: false, blockers: [{ kind: "mcp", name: "localdb", reason: "a package server, which never runs as you" }], warnings: [],
    });
    const reader = worker.runAsMeAgentEligibility({ name: "reader" });
    assert.equal(reader.eligible, true);
    assert.deepEqual(reader.warnings, ["MCP server gone is not in the deployment catalog"]);
    assert.equal(worker.runAsMeAgentEligibility({ name: "app:reader" })?.eligible, true, "a namespace:name deployment child is found");

    const snap = worker.runAsMeEligibilitySnapshot();
    assert.equal(snap.agents["package:pkg-x:pkg-reader"].eligible, false);
    assert.equal(snap.agents["deployment:reader"].eligible, true);
});

test("a root or child bound to that package copy is refused before any model session or relay opens", async (t) => {
    withIdentity(t);
    const worker = workerWithPackage();
    const home = tmp("ps-raw-home-");
    const configs = [];
    const opened = [];
    const relay = { dir: home, open: async (o) => { opened.push(o); return { socketPath: path.join(home, "r.sock"), ticket: "t".padEnd(43, "x") }; },
        closeSession: () => {}, closeAll: () => {} };
    const ROWS = { "id-root": "user", "id-child": "user" };
    const manager = new SessionManager(undefined, null, {
        agentPromptLookup: worker._agentPromptLookup,
        agentMcpServers: worker.agentMcpServers,
        mcpIdentityContexts: worker._mcpIdentityContexts,
        mcpCredentialTargets: worker._mcpCredentialTargets,
        identityMcpRelay: () => relay,
        runAsMeAgentEligibility: (agent) => worker.runAsMeAgentEligibility(agent),
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    manager.ensureClient = async () => ({ createSession: async (c) => { configs.push(c); return {}; }, resumeSession: async (_id, c) => { configs.push(c); return {}; }, deleteSession: async () => {} });
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => ROWS[id] ? { mode: "user", provider: "test", subject: "alice", rootSessionId: "id-root" } : null,
        getSession: async (id) => ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null,
        recordEvents: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
    const refused = (err) => {
        assert.ok(err instanceof IdentitySessionError, `${err?.name}: ${err?.message}`);
        assert.equal(err.code, IDENTITY_SESSION_DENIED);
        assert.match(err.message, /^Run as me is not available for pkg-reader\. Off as you: localdb \(a package server, which never runs as you\)/);
        return true;
    };
    for (const id of ["id-root", "id-child"]) {
        await assert.rejects(manager.getOrCreate(id, { toolNames: [], boundAgentName: "pkg-reader", boundAgentPackageId: "pkg-x" }, { turnIndex: 0 }), refused);
    }
    await assert.rejects(manager.assertRunAsMeChildAgent("id-root", { name: "pkg-reader", packageId: "pkg-x" }), refused);
    assert.equal(configs.length, 0, "no model session was created");
    assert.equal(opened.length, 0, "no relay was opened");
});
