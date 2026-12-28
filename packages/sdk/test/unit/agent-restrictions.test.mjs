/**
 * Agent restrictions: toolCeiling and rootOnly (agent front matter, schemaVersion 6).
 *
 * toolCeiling is the most platform tools a session bound to the agent is offered. Such an agent also gets only the MCP
 * servers it declares (no base map, no saved or later attachment), no native tasks unless `task` is named, and its
 * permission handler refuses anything outside. rootOnly lets the agent run only as a top-level session: never a sub-agent or
 * a Workflow agent node, and never where the session's place cannot be read. Both are checked at every bind (create, warm
 * resume, cold replay), before any model session or relay opens. Two readers, each limited to one user-only server, cannot
 * reach the other's server, and the other's relay never opens. Agents without the fields are unchanged, and a loader that
 * does not know the fields skips such an agent (schemaVersion 6).
 *
 * Run: node --test test/unit/agent-restrictions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadAgentFiles } from "../../dist/agent-loader.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { AgentPlacementError, agentCeilingToolAllowlist } from "../../dist/session-manager.js";
import { registerActivities, resolveAgentDefinitionForCaller } from "../../dist/session-proxy.js";
import { declareRunAsMeToolAccess, identityRegistryFor } from "../helpers/identity-registry.mjs";
import { cliMcpView } from "../helpers/mcp-launch.mjs";

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
// The fixture's own model catalog. Without it the worker reads whatever catalog the working directory holds
// (CI copies .model_providers.example.json, which names no default model), and getOrCreate refuses to start.
const modelCatalog = () => {
    const file = path.join(tmp("ps-restrict-models-"), "model_providers.json");
    fs.writeFileSync(file, JSON.stringify({ defaultModel: "test-models:test-model", providers: [{
        id: "test-models", type: "github", githubToken: "fixture-token", models: [{ name: "test-model" }] }] }));
    return file;
};
const quiet = (t) => {
    const warn = console.warn; const log = console.log;
    console.warn = () => {}; console.log = () => {};
    t.after(() => { console.warn = warn; console.log = log; });
};

function agentsDir(files) {
    const dir = tmp("ps-restrict-agents-");
    for (const [file, fm] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), `---\n${fm}\n---\n\nYou are a test agent.\n`);
    return dir;
}

test("loader: absent, [] and a list are distinct; rootOnly is true or false; both need schemaVersion 6; a bad value skips the agent", (t) => {
    quiet(t);
    const dir = agentsDir({
        "plain.agent.md": "schemaVersion: 6\nversion: 1\nname: plain",
        "empty.agent.md": "schemaVersion: 6\nversion: 1\nname: empty\ntoolCeiling: []",
        "inline.agent.md": "schemaVersion: 6\nversion: 1\nname: inline\ntoolCeiling: [ask_user, wait]\nrootOnly: true",
        "block.agent.md": "schemaVersion: 6\nversion: 1\nname: block\ntoolCeiling:\n  - ask_user\nrootOnly: false",
        "old-ceiling.agent.md": "schemaVersion: 5\nversion: 1\nname: old-ceiling\ntoolCeiling: [ask_user]",
        "old-root.agent.md": "schemaVersion: 5\nversion: 1\nname: old-root\nrootOnly: true",
        "bad-root.agent.md": "schemaVersion: 6\nversion: 1\nname: bad-root\nrootOnly: yes",
        "bad-ceiling.agent.md": "schemaVersion: 6\nversion: 1\nname: bad-ceiling\ntoolCeiling: ask_user",
        "legacy.agent.md": "schemaVersion: 2\nversion: 1\nname: legacy",
    });
    const byName = Object.fromEntries(loadAgentFiles(dir).map((agent) => [agent.name, agent]));
    assert.deepEqual(Object.keys(byName).sort(), ["block", "empty", "inline", "legacy", "plain"]);
    assert.equal("toolCeiling" in byName.plain, false, "absent stays absent");
    assert.equal("rootOnly" in byName.plain, false);
    assert.equal("toolCeiling" in byName.legacy, false);
    assert.deepEqual(byName.empty.toolCeiling, [], "[] is an empty ceiling, not absence");
    assert.deepEqual(byName.inline.toolCeiling, ["ask_user", "wait"]);
    assert.equal(byName.inline.rootOnly, true);
    assert.deepEqual(byName.block.toolCeiling, ["ask_user"]);
    assert.equal(byName.block.rootOnly, false);
});

test("agentCeilingToolAllowlist cuts platform tools to the ceiling and keeps only the kept servers' MCP tools", () => {
    assert.deepEqual(agentCeilingToolAllowlist(["ask_user"], null, ["userapi"], null), ["ask_user", "mcp:*"]);
    assert.deepEqual(agentCeilingToolAllowlist([], null, ["userapi"], null), ["mcp:*"]);
    assert.deepEqual(agentCeilingToolAllowlist(["ask_user"], null, [], null), ["ask_user"]);
    assert.deepEqual(agentCeilingToolAllowlist(["ask_user", "bash"], ["ask_user", "wait"], [], null), ["ask_user"], "never adds a tool another limit removed");
    assert.deepEqual(agentCeilingToolAllowlist(["ask_user"], ["ask_user"], ["userapi"], ["ask_user", "mcp:userapi-read"]), ["ask_user", "mcp:userapi-read"]);
});

// ── A worker with two readers, each limited to one user-only server ────────────────

const STDIO = (name, extra = {}) => ({ type: "stdio", command: "node", args: [`./${name}-proxy.mjs`], tools: ["read"], ...extra });

function plugin() {
    const dir = tmp("ps-restrict-plugin-");
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({
        userapi: STDIO("userapi", { identityContexts: ["user"], identityContextsVersion: 2, credentialTarget: "userapi", allowedAgents: ["reader-a"] }),
        opsapi: STDIO("opsapi", { identityContexts: ["user"], identityContextsVersion: 2, credentialTarget: "opsapi", allowedAgents: ["reader-b"] }),
        memo: STDIO("memo", { identityContexts: ["user"], identityContextsVersion: 2, credentialTarget: "memo" }),
        wiki: STDIO("wiki"),
    }, null, 2));
    fs.mkdirSync(path.join(dir, "agents"));
    const agent = (file, fm) => fs.writeFileSync(path.join(dir, "agents", file), `---\n${fm}\n---\n\nYou are a test agent.\n`);
    agent("reader-a.agent.md", "schemaVersion: 6\nversion: 1\nname: reader-a\nmcpServers: [userapi]\ntoolCeiling: [ask_user]\nrootOnly: true");
    // A reader that also names the other reader's server: allowedAgents refuses it, so it is not eligible to run as you.
    agent("reader-x.agent.md", "schemaVersion: 6\nversion: 1\nname: reader-x\nmcpServers: [userapi, opsapi]\ntoolCeiling: [ask_user]\nrootOnly: true");
    agent("reader-b.agent.md", "schemaVersion: 6\nversion: 1\nname: reader-b\nmcpServers: [opsapi]\ntoolCeiling: [ask_user]\nrootOnly: true");
    agent("ceiling-only.agent.md", "schemaVersion: 6\nversion: 1\nname: ceiling-only\nmcpServers: [wiki]\ntoolCeiling: [ask_user]");
    agent("ceiling-shell.agent.md", "schemaVersion: 6\nversion: 1\nname: ceiling-shell\ntoolCeiling: [bash]");
    agent("ceiling-view.agent.md", "schemaVersion: 6\nversion: 1\nname: ceiling-view\ntoolCeiling: [view]");
    agent("legacy.agent.md", "schemaVersion: 2\nversion: 1\nname: legacy\nmcpServers: [wiki]");
    return dir;
}

function fixture(t, { rows = {} } = {}) {
    quiet(t);
    identityRegistryFor(t, true);
    const stateDir = path.join(tmp("ps-restrict-state-"), "session-state");
    const worker = new PilotSwarmWorker({
        sessionStateDir: stateDir, pluginDirs: [plugin()], workerNodeId: "test-restrict",
        modelProvidersPath: modelCatalog(),
        // Direct worker-config servers apply to every session (the base map).
        mcpServers: { common: STDIO("common", { identityContexts: ["default", "user"], identityContextsVersion: 2 }) },
    });
    // The deployment's explicit Run-as-me access, one row per method each server offers (a method without a row is offered
    // to nobody), so the ceiling decides.
    declareRunAsMeToolAccess({ mcpServers: Object.fromEntries(["common", "userapi", "opsapi", "memo", "wiki"].map((server) => [server, ["read"]])) });
    // The worker's user delegation is what lets a relayed server run as you; a stand-in here, as the relay below is.
    worker._identityUserDelegation = {};
    const manager = worker.sessionManager;
    const home = manager.sessionStateDir ?? tmp("ps-restrict-home-");
    const configs = [];
    const opened = [];
    const state = { selections: [] };
    const relay = {
        dir: home,
        open: async (o) => { opened.push(o); return { socketPath: path.join(home, "r.sock"), ticket: `t${opened.length}`.padEnd(43, "x") }; },
        closeSession: () => {}, closeAll: () => {},
    };
    manager.workerDefaults.identityMcpRelay = () => relay;
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    const plans = new Map();
    const results = [];
    const open = (c) => {
        // What each CLI server stands for (a STDIO server reaches the CLI as the host shim with a ticket).
        configs.push({ ...c, ...(c.mcpServers ? { mcpServers: cliMcpView(manager, c.mcpServers) } : {}) });
        fs.mkdirSync(path.join(stateDir, c.sessionId), { recursive: true });
        return fakeCopilotSession(c, plans, results);
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c), deleteSession: async () => {} });
    const ROWS = { "id-root": { mode: "user" }, "m-root": { mode: "default" }, "id-child": { mode: "user", parent: "id-root" },
        "m-child": { mode: "default", parent: "m-root" }, ...rows };
    manager.setSessionCatalog({
        // The MCP caller is the row's bound name under its built-in provider pin (bindingOf), never its mode.
        getSessionIdentity: async (id) => ROWS[id] ? { mode: ROWS[id].mode, provider: ROWS[id].mode === "user" ? "test" : null,
            subject: ROWS[id].mode === "user" ? "alice" : null, rootSessionId: ROWS[id].parent ?? id,
            identity: ROWS[id].mode, binding: ROWS[id].mode === "user" ? "owner-token-broker" : "ambient" } : null,
        getSession: async (id) => { if (ROWS[id]?.unreadable) throw new Error("catalog read failed"); return ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running",
            status: "running", isSystem: false, parentSessionId: ROWS[id].parent ?? null, rootSessionId: ROWS[id].parent ?? id } : null; },
        getSessionCapabilities: async () => ({ revision: 1, selections: state.selections }),
        recordEvents: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); });
    return { worker, manager, configs, opened, state, plans, results };
}

/** A Copilot session stand-in whose send() calls the turn's registered handlers for the planned tool names. */
function fakeCopilotSession(config, plans, results) {
    const listeners = [];
    let registered = new Map();
    const emit = (event) => { for (const l of [...listeners]) if (!l.type || l.type === event.type) l.fn(event); };
    return {
        sessionId: config.sessionId,
        registerTools(tools) { registered = new Map(tools.map((tool) => [tool.name, tool])); },
        on(typeOrFn, fn) {
            const entry = typeof typeOrFn === "function" ? { fn: typeOrFn } : { type: typeOrFn, fn };
            listeners.push(entry);
            return () => { const i = listeners.indexOf(entry); if (i >= 0) listeners.splice(i, 1); };
        },
        async send() {
            const plan = plans.get(config.sessionId) ?? [];
            setImmediate(async () => {
                for (const name of plan) {
                    const tool = registered.get(name);
                    let threw = null;
                    try { if (tool) await tool.handler({}, { sessionId: `cli-${config.sessionId}`, toolCallId: `call-${name}` }); }
                    catch (error) { threw = error; }
                    results.push({ sessionId: config.sessionId, tool: name, offered: Boolean(tool), threw });
                }
                emit({ type: "assistant.message", data: { content: "done", messageId: "m1" } });
                emit({ type: "session.idle", data: {} });
            });
            return "msg-1";
        },
        abort: async () => {}, disconnect: async () => {}, getMessages: async () => [],
        rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) },
            tools: { initializeAndValidate: async () => ({}), getCurrentMetadata: async () => ({ tools: [] }) } },
    };
}

const toolNames = (config) => (config.tools ?? []).map((tool) => tool.name).sort();
const mcpNames = (config) => Object.keys(config.mcpServers ?? {}).sort();
const ask = (config, request) => config.onPermissionRequest(request, { sessionId: config.sessionId });

test("a reader as you gets only its own allowed server through the relay, ask_user, no native tasks and no base map", async (t) => {
    const { manager, configs, opened, worker } = fixture(t);
    assert.equal(worker.runAsMeAgentEligibility({ name: "reader-a" })?.eligible, true, "a reader is eligible to run as you");
    assert.deepEqual(worker.runAsMeAgentEligibility({ name: "reader-x" })?.blockers.map((b) => b.name), ["userapi", "opsapi"],
        "a lookalike that names both servers is admitted to neither, so it is not eligible");
    await manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "reader-a" }, { turnIndex: 0 });
    const c = configs.at(-1);
    assert.deepEqual(mcpNames(c), ["userapi"], "opsapi is not admitted (allowedAgents), common (base map) is dropped");
    assert.ok(c.mcpServers.userapi.env?.PILOTSWARM_IDENTITY_RELAY_TICKET, "the server runs through the relay");
    assert.deepEqual(opened.map((o) => o.server), ["userapi"], "only the reader's own relay opened");
    assert.deepEqual(c.availableTools, ["ask_user", "mcp:*"]);
    assert.deepEqual(toolNames(c), ["ask_user"], "only ask_user is declared");
    assert.deepEqual(c.customAgents, [], "no native tasks");
    assert.ok(c.excludedTools.includes("task"));
    assert.equal((await ask(c, { kind: "custom-tool", toolName: "ask_user" })).kind !== "reject", true, "the positive control: it may ask its owner");
    assert.equal((await ask(c, { kind: "mcp", serverName: "userapi", toolName: "read" })).kind !== "reject", true, "and read its own server");
    for (const request of [{ kind: "mcp", serverName: "opsapi", toolName: "read" }, { kind: "custom-tool", toolName: "use_package" },
        { kind: "custom-tool", toolName: "spawn_agent" }, { kind: "custom-tool", toolName: "send_session_message" }, { kind: "shell" }]) {
        const answer = await ask(c, request);
        assert.equal(answer.kind, "reject", JSON.stringify(request));
        assert.match(answer.feedback, /AGENT_TOOL_CEILING|not available|outside/);
    }
    assert.deepEqual(opened.map((o) => o.server), ["userapi"], "a refused request opens no relay");
});

test("a ceiling that names a CLI tool lets that tool's permission requests through (the CLI asks by kind), and no other kind", async (t) => {
    const { manager, configs } = fixture(t, { rows: { "st-shell": { mode: "default" }, "st-view": { mode: "default" }, "st-none": { mode: "default" } } });
    const kinds = ["shell", "read", "write", "url"];
    for (const [agent, session, allowed] of [["ceiling-shell", "st-shell", kinds], ["ceiling-view", "st-view", ["read"]], ["ceiling-only", "st-none", []]]) {
        await manager.getOrCreate(session, { toolNames: [], boundAgentName: agent }, { turnIndex: 0 });
        const c = configs.at(-1);
        for (const kind of kinds) {
            assert.equal((await ask(c, { kind })).kind !== "reject", allowed.includes(kind), `${agent} ${kind}`);
        }
    }
});

test("cross-refusal both ways, at create, warm resume and cold replay: neither reader reaches the other's server or relay", async (t) => {
    const { manager, configs, opened } = fixture(t, { rows: { "id-root-b": { mode: "user" } } });
    for (const [session, agent, own, other] of [["id-root", "reader-a", "userapi", "opsapi"], ["id-root-b", "reader-b", "opsapi", "userapi"]]) {
        for (const turnIndex of [0, 1, "replay"]) {
            if (turnIndex === "replay") await manager.dropWarmSession(session);
            await manager.getOrCreate(session, { toolNames: [], boundAgentName: agent }, { turnIndex: turnIndex === "replay" ? 2 : turnIndex });
            const c = configs.at(-1);
            assert.deepEqual(mcpNames(c), [own], `${agent} turn ${turnIndex}`);
            const answer = await ask(c, { kind: "mcp", serverName: other, toolName: "read" });
            assert.equal(answer.kind, "reject", `${agent} is refused ${other} (turn ${turnIndex})`);
        }
        assert.equal(opened.some((o) => o.sessionId === session && o.server === other), false, `${other}'s relay never opened for ${agent}`);
        assert.ok(opened.some((o) => o.sessionId === session && o.server === own), `${agent}'s own relay opened`);
    }
});

test("a saved or later attachment never widens a ceilinged agent; the same attachment does attach for Generic", async (t) => {
    const { manager, configs, opened, state, worker } = fixture(t);
    const source = worker._capabilitySources.find((candidate) => Object.hasOwn(candidate.mcpServers ?? {}, "memo"));
    assert.ok(source, "the fixture's static source serves memo");
    state.selections = [{ sourceId: source.id, tools: [], mcpServers: ["memo"] }];
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.ok(mcpNames(configs.at(-1)).includes("memo"), "positive control: a Generic owner-bound root attaches memo");
    await manager.dropWarmSession("id-root");
    opened.length = 0;
    await manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "reader-a" }, { turnIndex: 2 });
    assert.deepEqual(mcpNames(configs.at(-1)), ["userapi"], "the reader keeps only its own server");
    assert.equal(opened.some((o) => o.server === "memo"), false, "memo's relay never opened for the reader");
});

test("rootOnly: refused as a sub-agent, a Workflow agent node, or with no readable row, before any model session or relay", async (t) => {
    const { manager, configs, opened } = fixture(t, { rows: { "id-gone": { mode: "user", unreadable: true } } });
    const refused = (err) => {
        assert.ok(err instanceof AgentPlacementError, `${err?.name}: ${err?.message}`);
        assert.equal(err.code, "AGENT_ROOT_ONLY");
        return true;
    };
    await assert.rejects(manager.getOrCreate("id-child", { toolNames: [], boundAgentName: "reader-a" }, { turnIndex: 0 }), refused);
    await assert.rejects(manager.getOrCreate("m-child", { toolNames: [], boundAgentName: "reader-a" }, { turnIndex: 0 }), refused);
    await assert.rejects(manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "reader-a", workflowAgentChild: true }, { turnIndex: 0 }), refused);
    // A row that cannot be read refuses the turn earlier still: its lineage is unknown (IDENTITY_LOOKUP_UNAVAILABLE).
    await assert.rejects(manager.getOrCreate("id-gone", { toolNames: [], boundAgentName: "reader-a" }, { turnIndex: 0 }),
        (err) => err?.code === "IDENTITY_LOOKUP_UNAVAILABLE");
    // A child refused once is refused again on a later turn (cold replay).
    await assert.rejects(manager.getOrCreate("id-child", { toolNames: [], boundAgentName: "reader-a" }, { turnIndex: 3 }), refused);
    assert.equal(configs.length, 0, "no model session was created");
    assert.equal(opened.length, 0, "no relay was opened");
    // A ceiling alone does not restrict placement; rootOnly alone does not limit tools.
    await manager.getOrCreate("m-child", { toolNames: [], boundAgentName: "ceiling-only" }, { turnIndex: 0 });
    assert.deepEqual(configs.at(-1).availableTools, ["ask_user", "mcp:*"]);
});

test("an agent without the fields is unchanged: base map, its servers, no ceiling", async (t) => {
    const { manager, configs, opened } = fixture(t);
    await manager.getOrCreate("m-root", { toolNames: [], boundAgentName: "legacy" }, { turnIndex: 0 });
    const c = configs.at(-1);
    assert.deepEqual(mcpNames(c), ["common", "wiki"]);
    assert.equal("availableTools" in c, false, "no allowlist for a managed legacy agent");
    assert.ok(toolNames(c).length > 5, "its platform tools are declared as before");
    await manager.getOrCreate("m-child", { toolNames: [], boundAgentName: "legacy" }, { turnIndex: 0 });
    assert.deepEqual(mcpNames(configs.at(-1)), ["common", "wiki"], "it may run as a child");
    assert.equal(opened.length, 0);
});

test("at dispatch: handlers outside the ceiling refuse and ask_user runs, on a new and a warm session, as you and managed", async (t) => {
    const { manager, plans, results } = fixture(t);
    const EXCLUDED = ["spawn_agent", "send_session_message", "use_package", "store_fact", "draw_canvas", "wait"];
    for (const [id, agent] of [["id-root", "reader-a"], ["m-root", "ceiling-only"]]) {
        for (const turnIndex of [0, 1]) {
            const session = await manager.getOrCreate(id, { toolNames: [], boundAgentName: agent }, { turnIndex });
            plans.set(id, ["ask_user", ...EXCLUDED]);
            results.length = 0;
            await session.runTurn("Call every tool once.");
            const byTool = new Map(results.map((r) => [r.tool, r]));
            assert.ok(byTool.get("ask_user")?.offered, `${agent} turn ${turnIndex}: ask_user has a handler`);
            assert.doesNotMatch(String(byTool.get("ask_user").threw?.message ?? ""), /AGENT_TOOL_CEILING/, "ask_user runs");
            for (const name of EXCLUDED) {
                const call = byTool.get(name);
                assert.ok(!call?.offered || /AGENT_TOOL_CEILING/.test(String(call.threw?.message)),
                    `${agent} turn ${turnIndex}: ${name} never runs (${call?.threw?.message ?? "ran"})`);
            }
            const refused = EXCLUDED.filter((name) => /AGENT_TOOL_CEILING/.test(String(byTool.get(name)?.threw?.message)));
            assert.ok(refused.includes("spawn_agent") && refused.includes("send_session_message"),
                `${agent} turn ${turnIndex}: the registered handlers themselves refuse (${refused})`);
        }
    }
});

test("spawn: the resolver keeps rootOnly, and the durable spawn activity refuses a root-only agent before any child exists", async (t) => {
    const { worker } = fixture(t);
    const userAgents = worker._loadedAgents;
    const def = await resolveAgentDefinitionForCaller({ agentName: "reader-a", userAgents, systemAgents: [], getCallerOwnerKey: async () => null });
    assert.equal(def?.rootOnly, true, "spawn_agent's resolver carries rootOnly to its pre-create check");
    const legacy = await resolveAgentDefinitionForCaller({ agentName: "legacy", userAgents, systemAgents: [], getCallerOwnerKey: async () => null });
    assert.equal("rootOnly" in legacy, false);

    const activities = new Map();
    // No store URL: an activity that gets past the root-only check fails at its first client step, so nothing is created.
    registerActivities({ registerActivity: (name, fn) => activities.set(name, fn) }, worker.sessionManager, null, undefined, null, undefined,
        undefined, undefined, {}, [], null, userAgents.map((a) => a.name), userAgents);
    const spawn = activities.get("spawnChildSession");
    const ctx = { traceInfo() {}, instanceId: "session-id-root" };
    await assert.rejects(spawn(ctx, { parentSessionId: "id-root", config: { boundAgentName: "reader-a" }, task: "t" }),
        (err) => err instanceof AgentPlacementError && err.code === "AGENT_ROOT_ONLY");
    await assert.rejects(spawn(ctx, { parentSessionId: "id-root", config: {}, agentId: "reader-b", task: "t" }),
        (err) => err instanceof AgentPlacementError);
    await assert.rejects(spawn(ctx, { parentSessionId: "id-root", config: { boundAgentName: "legacy" }, task: "t" }),
        (err) => !(err instanceof AgentPlacementError) && /No storeUrl/.test(err.message), "positive control: a legacy agent passes the check");
});
