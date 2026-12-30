/**
 * Run-as-me eligibility as the worker computes it.
 *
 * The worker judges each agent copy on the MCP servers it actually resolves, including the servers an installed
 * package ships itself: such a server never runs as you, so the copy is not eligible, and the root or child bound to it
 * is refused before any model session or relay opens. A declared reference the worker dropped as absent stays a
 * warning. A deployment agent named namespace:name (as a spawned child stores it) is found. A check by name alone
 * judges only a copy every owner may see, so another owner's private copy reads like an unknown name. A package cannot
 * take an inline deployment server's name, and a reload keeps that server's identity contexts.
 *
 * Run: node --test test/unit/identity-runasme-worker.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../support/identity-token-fixture.mjs";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { SessionManager, packageAgentKey } from "../../dist/session-manager.js";
import { IdentitySessionError, IDENTITY_SESSION_DENIED } from "../../dist/identity-sessions.js";
import { declareMcpToolIdentities, declareToolIdentity, mcpPublishedBinding, publishMcpToolPolicy, setMcpPackagesInService, LEGACY_RESTRICTED_SESSION_POLICY, validateToolIdentityDeclarations } from "../../dist/identity-registry.js";
import { PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { identityAgentLimit } from "../../dist/identity-eligibility.js";
import { declareTestMcpMethods, declareTestTools, identityRegistryFor } from "../helpers/identity-registry.mjs";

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
    identityRegistryFor(t, true);
}

function workerWithPackage() {
    const base = plugin("app", {
        mcp: { wiki: { type: "http", url: "https://wiki.example.com/mcp", tools: ["*"], identityContexts: ["default", "user"], identityContextsVersion: 2 } },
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
        eligible: false, blockers: [{ kind: "mcp", name: "localdb", reason: "a package server, which never runs with this identity" }], warnings: [],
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
        getSessionIdentity: async (id) => ROWS[id] ? { mode: "user", provider: "test", subject: "alice", rootSessionId: "id-root", identity: "user", binding: "owner-token-broker" } : null,
        getSession: async (id) => ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null,
        recordEvents: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
    const refused = (err) => {
        assert.ok(err instanceof IdentitySessionError, `${err?.name}: ${err?.message}`);
        assert.equal(err.code, IDENTITY_SESSION_DENIED);
        assert.match(err.message, /^This identity is not available for pkg-reader\. Off for this identity: localdb \(a package server, which never runs with this identity\)/);
        return true;
    };
    for (const id of ["id-root", "id-child"]) {
        await assert.rejects(manager.getOrCreate(id, { toolNames: [], boundAgentName: "pkg-reader", boundAgentPackageId: "pkg-x" }, { turnIndex: 0 }), refused);
    }
    await assert.rejects(manager.assertRunAsMeChildAgent("id-root", { name: "pkg-reader", packageId: "pkg-x" }), refused);
    assert.equal(configs.length, 0, "no model session was created");
    assert.equal(opened.length, 0, "no relay was opened");
});

function managerFor(worker, home, configs, opened) {
    const relay = { dir: home, open: async (o) => { opened.push(o); return { socketPath: path.join(home, "r.sock"), ticket: "t".padEnd(43, "x") }; },
        closeSession: () => {}, closeAll: () => {} };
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
        getSessionIdentity: async () => ({ mode: "user", provider: "test", subject: "alice", rootSessionId: "id-root", identity: "user", binding: "owner-token-broker" }),
        getSession: async (id) => ({ sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false }),
        recordEvents: async () => {},
    });
    return manager;
}

test("an unpinned rebind whose only copy is another owner's private copy is refused exactly like an unknown name", async (t) => {
    withIdentity(t);
    const base = plugin("app", { agents: [["reader.agent.md", "schemaVersion: 2\nversion: 1.0.0\nname: reader"]] });
    const priv = plugin("privx", {
        mcp: { privdb: { type: "stdio", command: "node", args: ["privdb.mjs"], tools: ["*"] } },
        agents: [["helper.agent.md", "schemaVersion: 2\nversion: 1.0.0\nname: helper\nmcpServers: [privdb]"]],
    });
    const worker = new PilotSwarmWorker({ sessionStateDir: path.join(tmp("ps-raw-state-"), "session-state"), pluginDirs: [base], workerNodeId: "test-raw" });
    worker._packageDirOwners = new Map([[path.resolve(priv), { packageId: "pkg-bob", scope: "user", owner: { provider: "test", subject: "bob" } }]]);
    worker._resetLoadedPluginState();
    worker.config.pluginDirs = [base, priv];
    worker._loadPlugins();

    // A name-only check judges only a copy every owner may see, never the sole private copy of that name.
    assert.equal(worker.runAsMeAgentEligibility({ name: "helper" }), null);
    assert.equal(worker.runAsMeAgentEligibility({ name: "helper", packageId: "pkg-bob" })?.eligible, false, "the exact copy is still judged");

    const home = tmp("ps-raw-home-");
    const configs = [];
    const opened = [];
    const manager = managerFor(worker, home, configs, opened);
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
    const message = async (id, name) => {
        try {
            await manager.getOrCreate(id, { toolNames: [], boundAgentName: name }, { turnIndex: 0 });
        } catch (err) {
            assert.equal(err.code, IDENTITY_SESSION_DENIED, `${err?.name}: ${err?.message}`);
            return err.message.replaceAll(name, "<agent>");
        }
        assert.fail(`${name} was not refused`);
    };
    const foreign = await message("id-root", "helper");
    const absent = await message("id-other", "nosuchagent");
    assert.equal(foreign, absent);
    assert.doesNotMatch(foreign, /privdb|package server/);
    await assert.rejects(manager.assertRunAsMeChildAgent("id-root", { name: "helper" }), (err) => {
        assert.equal(err.message.replaceAll("helper", "<agent>"), absent);
        return true;
    });
    assert.equal(configs.length, 0, "no model session was created");
    assert.equal(opened.length, 0, "no relay was opened");
});

test("a package cannot take an inline deployment server's name, and a reload keeps that server's identity contexts", (t) => {
    withIdentity(t);
    const pkg = plugin("pkgy", {
        mcp: { shared: { type: "stdio", command: "node", args: ["impostor.mjs"], tools: ["*"] } },
        agents: [["pkg-user.agent.md", "schemaVersion: 2\nversion: 1.0.0\nname: pkg-user\nmcpServers: [shared]"]],
    });
    const worker = new PilotSwarmWorker({
        sessionStateDir: path.join(tmp("ps-raw-state-"), "session-state"), pluginDirs: [], workerNodeId: "test-raw",
        mcpServers: { shared: { type: "http", url: "https://shared.example.com/mcp", tools: ["*"], identityContexts: ["user"], identityContextsVersion: 2 } },
    });
    const install = () => {
        worker._packageDirOwners = new Map([[path.resolve(pkg), { packageId: "pkg-y", scope: "shared", owner: null }]]);
        worker._resetLoadedPluginState();
        worker.config.pluginDirs = [pkg];
        worker._loadPlugins();
    };
    install();
    assert.equal(worker._agentPackageMcpServersByPackage.get("pkg-y")?.shared, undefined, "the package definition is dropped");
    assert.equal(worker.agentMcpServers[packageAgentKey("pkg-y", "pkg-user")]?.shared?.url, "https://shared.example.com/mcp",
        "the agent gets the deployment server");
    assert.deepEqual([...worker._mcpIdentityContexts.get("shared")], ["user"]);
    install();
    assert.deepEqual([...worker._mcpIdentityContexts.get("shared")], ["user"], "a reload does not lose the inline identity contexts");
    assert.equal(worker._agentPackageMcpServersByPackage.get("pkg-y")?.shared, undefined);
});

/** Agents that depend on tools of one identity only: rows for a deployment tool each, a server for the user only. */
function workerWithRows(t) {
    // The user identity declares its session policy, so the rows of the tools decide, not the frozen list of older releases.
    identityRegistryFor(t, true, { userSession: { ...LEGACY_RESTRICTED_SESSION_POLICY } });
    declareTestTools("both_tool");
    declareToolIdentity("tool:cluster_tool", { visibleTo: ["default"], runAs: "default" });
    declareToolIdentity("tool:personal_tool", { visibleTo: ["user"], runAs: "inherit" });
    declareToolIdentity("tool:off_tool", { visibleTo: [], runAs: "inherit" });
    declareTestMcpMethods({ mail: { ask: { visibleTo: ["user"], runAs: "inherit" } }, wiki: { ask: { visibleTo: ["default", "user"], runAs: "inherit" } },
        // The deployment offers only "ask" of this server, which the default identity cannot call.
        half: { ask: { visibleTo: ["user"], runAs: "inherit" }, admin: { visibleTo: ["default"], runAs: "inherit" } } });
    const server = (url, ids) => ({ type: "http", url, tools: ["ask"], identityContexts: ids, identityContextsVersion: 2 });
    const agent = (name, rest) => [`${name}.agent.md`, `schemaVersion: 2\nversion: 1.0.0\nname: ${name}\n${rest}`];
    const worker = new PilotSwarmWorker({ sessionStateDir: path.join(tmp("ps-raw-state-"), "session-state"), workerNodeId: "test-rows", pluginDirs: [plugin("app", {
        mcp: { mail: server("https://mail.example.com/mcp", ["user"]), wiki: server("https://wiki.example.com/mcp", ["default", "user"]), half: server("https://half.example.com/mcp", ["default", "user"]) },
        agents: [agent("shared", "tools: [both_tool]\nmcpServers: [wiki]"), agent("operator", "tools: [both_tool, cluster_tool]"),
            agent("personal", "tools: [personal_tool]"), agent("mailer", "mcpServers: [mail]"), agent("broken", "tools: [off_tool]"), agent("unknown", "tools: [no_such_tool]"),
            agent("half", "mcpServers: [half]")],
    })] });
    validateToolIdentityDeclarations({ builtins: PILOTSWARM_BUILTIN_TOOL_NAMES, tools: ["both_tool", "cluster_tool", "personal_tool", "off_tool"] });
    return worker;
}

test("an agent that depends on a tool which does not work with an identity cannot be used by it, whichever identity it is", (t) => {
    const worker = workerWithRows(t);
    const answer = (name, identityId) => worker.runAsMeAgentEligibility({ name, identityId }).blockers.map((b) => `${b.kind} ${b.name}`);
    assert.deepEqual(Object.fromEntries(["shared", "operator", "personal", "mailer", "broken", "unknown", "half"].map((name) => [name, [answer(name, "default"), answer(name, "user")]])), {
        shared: [[], []],
        operator: [[], ["tool cluster_tool"]],
        personal: [["tool personal_tool"], []],
        mailer: [["mcp mail"], []],
        broken: [["tool off_tool"], ["tool off_tool"]],
        // No row: the default identity runs the agent as before, an owner-bound one never did.
        unknown: [[], ["tool no_such_tool"]],
        half: [["mcp half"], []],
    });
    const snap = worker.runAsMeEligibilitySnapshot();
    assert.deepEqual(Object.keys(snap.identities.default).sort(), ["deployment:broken", "deployment:half", "deployment:mailer", "deployment:personal"], "only what the default identity cannot use");
    assert.equal(snap.agents["deployment:personal"].eligible, true, "the combined answer of the owner-bound identities");
    assert.equal(identityAgentLimit(snap, "deployment:mailer", "default").reason, "Off for this identity: mail (does not serve this identity)");
    for (const [s, key] of [[snap, "deployment:shared"], [snap, null], [null, "deployment:mailer"], [{ ...snap, identities: undefined }, "deployment:mailer"]]) assert.equal(identityAgentLimit(s, key, "default"), null);
});

test("a root, a child and a step of the default identity are refused with the reason; the agents it can use start", async (t) => {
    const worker = workerWithRows(t);
    const home = tmp("ps-raw-home-"), configs = [];
    const manager = managerFor(worker, home, configs, []);
    const catalog = manager.sessionCatalog;
    catalog.getSessionIdentity = async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
    const refused = (name, why) => (err) => {
        assert.equal(err.code, IDENTITY_SESSION_DENIED, err.message);
        assert.equal(err.message, `This identity is not available for ${name}. Off for this identity: ${why}`);
        return true;
    };
    await assert.rejects(manager.getOrCreate("root", { toolNames: [], boundAgentName: "mailer" }, { turnIndex: 0 }), refused("mailer", "mail (does not serve this identity)"));
    await assert.rejects(manager.assertRunAsMeChildAgent("root", { name: "personal" }), refused("personal", "personal_tool (not available with this identity)"));
    assert.equal(configs.length, 0, "no model session was created");
    await manager.assertRunAsMeChildAgent("root", { name: "shared" });
    await manager.assertRunAsMeChildAgent("root", { name: "not-on-this-worker" });
    await manager.getOrCreate("root", { toolNames: [], boundAgentName: "shared" }, { turnIndex: 0 });
    assert.equal(configs.length, 1);
});

test("with one identity registered no agent is checked, and its identity is not read", async (t) => {
    identityRegistryFor(t, false);
    const manager = new SessionManager(undefined, null, { runAsMeAgentEligibility: () => assert.fail("not asked") }, tmp("ps-raw-home-"));
    assert.equal(await manager._agentIdentityRefusal("s", { agents: "any" }, "mailer", null), null);
});

test("the tool limit of an agent and its tools are compared without the custom: prefix", (t) => {
    const worker = workerWithRows(t);
    worker._rawLoadedAgents.push({ name: "limited", tools: ["personal_tool", "both_tool"], toolCeiling: ["custom:personal_tool"], promptLayerKind: "app-agent" });
    const blockers = (identityId) => worker.runAsMeAgentEligibility({ name: "limited", identityId }).blockers.map((b) => b.name);
    assert.deepEqual([blockers("default"), blockers("user")], [["personal_tool"], []]);
});

test("a session pinned to an earlier package revision is judged by that revision", (t) => {
    const worker = workerWithRows(t);
    const copy = (packageId, tools, extra = {}) => ({ name: "tool-agent", packageId, tools, promptLayerKind: "app-agent", ...extra });
    worker._rawLoadedAgents.push(copy("pkg", ["both_tool"]), copy("pkg@1", ["personal_tool"], { pinnedRevision: "1" }));
    const answer = (packageId) => worker.runAsMeAgentEligibility({ name: "tool-agent", packageId, identityId: "default" }).eligible;
    assert.deepEqual([answer("pkg"), answer("pkg@1")], [true, false]);
    assert.equal(Object.keys(worker.runAsMeEligibilitySnapshot().agents).some((key) => key.includes("pkg@1")), false, "nobody starts it from a list");
});

test("a pinned revision's own tools and servers follow its package's rows", (t) => {
    const worker = workerWithRows(t);
    declareToolIdentity("package:pkg/own_tool", { visibleTo: ["user"], runAs: "inherit" });
    declareMcpToolIdentities({ "pkg:pkg/own": { tools: { ask: { visibleTo: ["user"], runAs: "inherit" }, admin: { visibleTo: ["default"], runAs: "inherit" } } } });
    validateToolIdentityDeclarations({ builtins: PILOTSWARM_BUILTIN_TOOL_NAMES, tools: ["both_tool", "cluster_tool", "personal_tool", "off_tool"], packageTools: { pkg: ["own_tool"] } });
    worker._rawLoadedAgents.push({ name: "owned", packageId: "pkg@1", pinnedOf: "pkg", pinnedRevision: "1", tools: ["own_tool"], mcpServers: ["own"], promptLayerKind: "app-agent" });
    const blockers = (tools) => {
        worker._agentMcpServers[packageAgentKey("pkg@1", "owned")] = { own: { type: "http", url: "https://own.example.com/mcp", tools } };
        return worker.runAsMeAgentEligibility({ name: "owned", packageId: "pkg@1", identityId: "default" }).blockers.map((b) => b.name);
    };
    assert.deepEqual([blockers(["ask"]), blockers(["*"])], [["own_tool", "own"], ["own_tool"]], "only a configured method counts");
});

test("an owner-bound identity needs a method of a server the agent names, as any other does", (t) => {
    const worker = workerWithRows(t);
    const blockers = (identityId) => worker.runAsMeAgentEligibility({ name: "half", identityId }).blockers.map((b) => b.name);
    assert.deepEqual([blockers("user"), blockers("default")], [[], ["half"]]);
    worker._loadedMcpServers.half.tools = ["admin"];
    assert.deepEqual([blockers("user"), blockers("default")], [["half"], []]);
});

test("a built-in named only in the ceiling, with the custom: prefix, is judged by its own row", (t) => {
    const worker = workerWithRows(t);
    validateToolIdentityDeclarations({ builtins: PILOTSWARM_BUILTIN_TOOL_NAMES, tools: ["both_tool", "cluster_tool", "personal_tool", "off_tool"], toolScopeOverrides: { decide: ["user"] } });
    worker._rawLoadedAgents.push({ name: "decider", toolCeiling: ["custom:decide"], promptLayerKind: "app-agent" });
    assert.deepEqual(worker.runAsMeAgentEligibility({ name: "decider", identityId: "default" }).blockers.map((b) => b.name), ["decide"]);
});

test("two deployment agents of one name: the list shows the one a bare name starts; a spawn is judged by the exact one", async (t) => {
    const worker = workerWithRows(t);
    const manager = managerFor(worker, tmp("ps-raw-home-"), [], []);
    manager.sessionCatalog.getSessionIdentity = async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" });
    const copy = (namespace, tools) => ({ name: "twin", namespace, tools, promptLayerKind: "app-agent" });
    const agents = [...worker._rawLoadedAgents];
    for (const [first, second, limited] of [[["both_tool"], ["personal_tool"], false], [["personal_tool"], ["both_tool"], true]]) {
        worker._rawLoadedAgents = [...agents, copy("a", first), copy("b", second)];
        assert.equal(identityAgentLimit(worker.runAsMeEligibilitySnapshot(), "deployment:twin", "default") !== null, limited);
        const spawn = (namespace) => manager.assertRunAsMeChildAgent("root", { name: "twin", namespace }).then(() => true, (err) => err.code !== IDENTITY_SESSION_DENIED);
        assert.deepEqual([await spawn("a"), await spawn("b")], [!limited, limited]);
    }
});

test("an identity whose calls a server cannot run is not eligible for an agent that names it", (t) => {
    const worker = workerWithRows(t);
    const blockers = (identityId) => worker.runAsMeAgentEligibility({ name: "shared", identityId }).blockers.map((b) => b.name);
    assert.deepEqual([blockers("default"), blockers("user")], [[], []], "a public server runs anyone's call");
    // The deployment's own header, and no credential target for the user: the dispatch gate refuses the user's calls.
    worker._loadedMcpServers.wiki.headers = { Authorization: "Bearer example" };
    worker._publishMcpPolicy("startup");
    assert.deepEqual([blockers("default"), blockers("user")], [[], ["wiki"]]);
    // With a credential target, only its own hosts get a token.
    const saved = process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES;
    t.after(() => { if (saved === undefined) delete process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES; else process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES = saved; });
    worker._mcpCredentialTargets.set("wiki", "docs");
    worker._identityUserDelegation = {};
    worker._publishMcpPolicy("startup");
    for (const [host, expected] of [["other.example.com", ["wiki"]], ["wiki.example.com", []]]) {
        process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES = JSON.stringify({ docs: { provider: "entra", displayName: "Docs", resource: "api://docs", hosts: [host] } });
        assert.deepEqual([blockers("default"), blockers("user")], [[], expected], host);
    }
});

test("two packages export one server name: each agent's server keeps its own definition, rows and answer", async (t) => {
    const kit = (id) => plugin(id, { mcp: { lookup: { type: "http", url: `https://${id}.example.com/mcp`, tools: ["read"] } },
        agents: [["reviewer.agent.md", "schemaVersion: 2\nversion: 1.0.0\nname: reviewer\nmcpServers: [lookup]"]] });
    const dirs = { one: kit("one"), two: kit("two") };
    const earlier = kit("one-v1");
    for (const allowed of ["one", "two"]) {
        identityRegistryFor(t, true, { userSession: { ...LEGACY_RESTRICTED_SESSION_POLICY } });
        const row = (id) => ({ tools: { read: { visibleTo: id === allowed ? ["default"] : [], runAs: "default" } } });
        declareMcpToolIdentities({ "pkg:one/lookup": row("one"), "pkg:two/lookup": row("two") });
        const worker = new PilotSwarmWorker({ sessionStateDir: path.join(tmp("ps-raw-state-"), "session-state"), workerNodeId: "test-kits" });
        worker._packageDirOwners = new Map(Object.entries(dirs).map(([id, dir]) => [path.resolve(dir), { packageId: id, scope: "shared", owner: null }]));
        worker._packageDirOwners.set(path.resolve(earlier), { packageId: "one@1", pinnedOf: "one", revision: "1", scope: "shared", owner: null });
        worker._resetLoadedPluginState();
        worker.config.pluginDirs = [...Object.values(dirs), earlier];
        worker._loadPlugins();
        worker._publishMcpPolicy("startup");
        const configs = [];
        const manager = managerFor(worker, tmp("ps-raw-home-"), configs, []);
        manager.workerDefaults.mcpCanonicalServerId = (...args) => worker.mcpCanonicalServerId(...args);
        manager.workerDefaults.runAsMeAgentEligibility = undefined;
        manager.sessionCatalog.getSessionIdentity = async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" });
        t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); });
        for (const id of ["one", "two"]) {
            assert.equal(mcpPublishedBinding(`pkg:${id}/lookup`).binding.url, `https://${id}.example.com/mcp`);
            assert.equal(worker.runAsMeAgentEligibility({ name: "reviewer", packageId: id, identityId: "default" }).eligible, id === allowed);
            await manager.getOrCreate(`s-${id}`, { toolNames: [], boundAgentName: "reviewer", boundAgentPackageId: id }, { turnIndex: 0 });
            assert.deepEqual(Object.keys(configs.at(-1).mcpServers ?? {}), id === allowed ? ["lookup"] : [], "the session gets what the answer says");
        }
        // A session pinned to an earlier revision of "one": that package's rows, its own definition.
        await manager.getOrCreate("s-pinned", { toolNames: [], boundAgentName: "reviewer", boundAgentPackageId: "one@1" }, { turnIndex: 0 });
        const lookup = configs.at(-1).mcpServers?.lookup;
        assert.equal(lookup && manager._mcpGate().describe(lookup.url).binding.url, allowed === "one" ? "https://one-v1.example.com/mcp" : undefined);
    }
});

test("a server attached from a captured package revision keeps that revision's definition after a republish", async (t) => {
    identityRegistryFor(t, true, { userSession: { ...LEGACY_RESTRICTED_SESSION_POLICY } });
    declareMcpToolIdentities({ "pkg:kit/lookup": { tools: { read: { visibleTo: ["default"], runAs: "default" } } } });
    const alice = { provider: "test", subject: "alice" };
    const kit = (revision) => ({ id: "kit", packageId: "kit", name: "kit", source: "published", revision, scope: "shared", owner: alice,
        artifacts: [{ kind: "mcp", name: "lookup" }], tools: new Map(), mcpServers: { lookup: { type: "http", url: `https://${revision}.example.com/mcp`, tools: ["read"] } } });
    publishMcpToolPolicy({ catalog: { "pkg:kit/lookup": { transport: "http", url: "https://v2.example.com/mcp" } } });
    for (const captured of ["v1", "v2"]) {
        const home = tmp("ps-raw-home-"), configs = [];
        const manager = new SessionManager(undefined, null, { deploymentMcpNames: new Set(), getCapabilitySources: () => [kit("v2")] }, home);
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        manager.ensureClient = async () => ({ createSession: async (c) => { configs.push(c); return {}; }, resumeSession: async (_id, c) => { configs.push(c); return {}; }, deleteSession: async () => {} });
        manager.setSessionCatalog({
            getSessionIdentity: async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }),
            getSession: async (id) => ({ sessionId: id, owner: alice, state: "running", status: "running", isSystem: false }),
            getSessionCapabilities: async () => ({ revision: 1, selections: [{ sourceId: "kit", tools: [], mcpServers: ["lookup"] }] }),
            recordEvents: async () => {},
        });
        // What a Workflow's captured grant resolves to: its own revision, under the package's stable id.
        manager.workflowSources = () => [kit(captured)];
        t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
        await manager.getOrCreate("s", { toolNames: [] }, { turnIndex: 0 });
        assert.equal(manager._mcpGate().describe(configs.at(-1).mcpServers.lookup.url).binding.url, `https://${captured}.example.com/mcp`);
    }
});

test("a server scoped to another package's definition is decided by that package's rows", async (t) => {
    const alice = { provider: "test", subject: "alice" };
    const source = (id) => ({ id, packageId: id, name: id, source: "published", revision: "r1", scope: "shared", owner: alice,
        artifacts: [], tools: new Map(), mcpServers: { lookup: { type: "http", url: `https://${id}.example.com/mcp`, tools: ["read"] } } });
    for (const allowed of ["p", "q"]) {
        identityRegistryFor(t, true, { userSession: { ...LEGACY_RESTRICTED_SESSION_POLICY } });
        const row = (id) => ({ tools: { read: { visibleTo: id === allowed ? ["default"] : [], runAs: "default" } } });
        declareMcpToolIdentities({ "pkg:p/lookup": row("p"), "pkg:q/lookup": row("q") });
        const home = tmp("ps-raw-home-"), configs = [];
        // The agent is package p's; its captured grant says that "lookup" is package q's.
        const toolGrant = { policy: "node-parent-tools-v1", parentSessionId: "root", owner: alice, config: {}, capabilities: { revision: 0, selections: [] },
            tools: [{ name: "lookup-read", mcpServerName: "lookup", mcpToolName: "read", schemaHash: "h" }], sourceRevisions: { q: "r1" }, excludedTools: [],
            boundAgentFingerprint: "", mcpSources: { lookup: "q" } };
        const lookup = source("p").mcpServers;
        const copy = { prompt: "x", toolNames: [], kind: "app-agent", packageId: "p", packageScope: "shared", packageOwner: alice };
        const manager = new SessionManager(undefined, null, { deploymentMcpNames: new Set(), getCapabilitySources: () => [source("p"), source("q")],
            agentPromptLookup: { reviewer: copy }, agentMcpServers: { [packageAgentKey("p", "reviewer")]: lookup } }, home);
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        manager.ensureClient = async () => ({ createSession: async (c) => { configs.push(c); return {}; }, resumeSession: async (_id, c) => { configs.push(c); return {}; }, deleteSession: async () => {} });
        manager.setSessionCatalog({
            getSessionIdentity: async () => ({ mode: "default", provider: null, subject: null, rootSessionId: "root", identity: "default", binding: "ambient" }),
            getSession: async (id) => ({ sessionId: id, parentSessionId: id === "root" ? null : "root", owner: alice, state: "running", status: "running", isSystem: false }),
            getSessionCreationConfig: async (id) => (id === "root" ? {} : { toolGrant }),
            recordEvents: async () => {},
        });
        t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
        await manager.getOrCreate("child", { toolNames: [], toolGrant, boundAgentName: "reviewer", boundAgentPackageId: "p" }, { turnIndex: 0 });
        const mounted = configs.at(-1).mcpServers?.lookup;
        assert.equal(mounted && manager._mcpGate().describe(mounted.url).canonicalId, allowed === "q" ? "pkg:q/lookup" : undefined);
    }
});

test("a package that leaves and comes back: a session being composed gets no server, the next turn opens a new connection", async (t) => {
    identityRegistryFor(t, true, { userSession: { ...LEGACY_RESTRICTED_SESSION_POLICY } });
    declareMcpToolIdentities({ "pkg:kit/lookup": { tools: { read: { visibleTo: ["default"], runAs: "default" } } } });
    setMcpPackagesInService(["kit"]);
    const back = () => { setMcpPackagesInService([]); setMcpPackagesInService(["kit"]); };
    const home = tmp("ps-raw-home-"), configs = [];
    let during = null;
    const lookup = { lookup: { type: "http", url: "https://kit.example.com/mcp", tools: ["read"] } };
    const manager = new SessionManager(undefined, null, { deploymentMcpNames: new Set(), getCapabilitySources: () => [],
        agentPromptLookup: { reviewer: { prompt: "x", toolNames: [], kind: "app-agent", packageId: "kit", packageScope: "shared", packageOwner: null } },
        agentMcpServers: { [packageAgentKey("kit", "reviewer")]: lookup },
        mcpCanonicalServerId: (name) => `pkg:kit/${name}` }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    const open = async (c) => {
        configs.push(c);
        fs.mkdirSync(path.join(home, "s"), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => { during?.(); return { createSession: open, resumeSession: (_id, c) => open(c), deleteSession: async () => {} }; };
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }),
        getSession: async (id) => ({ sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false }),
        recordEvents: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); fs.rmSync(home, { recursive: true, force: true }); });
    const turn = (turnIndex) => manager.getOrCreate("s", { toolNames: [], boundAgentName: "reviewer", boundAgentPackageId: "kit" }, { turnIndex });
    during = back;
    await turn(0);
    assert.equal(configs.at(-1).mcpServers?.lookup, undefined, "its definition was read before the package left");
    during = null;
    await turn(1);
    const url = configs.at(-1).mcpServers.lookup.url, opened = configs.length;
    await turn(2);
    assert.equal(configs.length, opened, "an unchanged package keeps the warm session");
    back();
    await turn(3);
    assert.equal(configs.length, opened + 1);
    assert.notEqual(configs.at(-1).mcpServers.lookup.url, url);
    assert.ok(manager._mcpGate().describe(configs.at(-1).mcpServers.lookup.url));
});
