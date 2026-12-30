/**
 * Run-as-me for named agents: every path that starts an agent in a Run-as-me tree uses the worker's
 * eligibility check and the same refusal. The worker re-checks when it binds the agent (root or child), refuses a
 * named child at spawn, and fails closed when it has no check. An eligible agent keeps the user-token servers its
 * allowedAgents admit, through the relay; an eligible agent outside allowedAgents gets none and opens no relay, and
 * cannot attach the server either.
 *
 * Run: node --test test/unit/identity-runasme-agents.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { IdentitySessionError, IDENTITY_SESSION_DENIED } from "../../dist/identity-sessions.js";
import { bindCapabilities } from "../../dist/capability-runtime.js";
import { declareRunAsMeToolAccess, identityRegistryFor, publishTestMcpCatalog } from "../helpers/identity-registry.mjs";
import { cliMcpView } from "../helpers/mcp-launch.mjs";

const ROWS = { "id-root": "user", "id-child": "user", "m-root": "default" };
const USER_API = { type: "stdio", command: "node", args: ["./userapi-proxy.mjs"], tools: ["fetch"] };
const ELIGIBILITY = {
    reader: { eligible: true, blockers: [], warnings: [] },
    analyst: { eligible: true, blockers: [], warnings: [] },
    assistant: { eligible: false, blockers: [{ kind: "tool", name: "create_work_pod", reason: "uses the deployment's own credentials" }], warnings: [] },
};
const agentEntry = (name) => ({ prompt: name, kind: "app-agent", toolNames: [], descriptor: { name } });

function managerFixture(t, { check = true } = {}) {
    identityRegistryFor(t, true);
    declareRunAsMeToolAccess({ mcpServers: { userapi: ["fetch"] } });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-idagents-"));
    const configs = [];
    const opened = [];
    const relay = {
        dir: home,
        open: async (o) => { opened.push(o); return { socketPath: path.join(home, "r.sock"), ticket: `t${opened.length}`.padEnd(43, "x") }; },
        closeSession: () => {},
        closeAll: () => {},
    };
    const checked = [];
    publishTestMcpCatalog({ userapi: USER_API }, { userapi: "userapi" });
    const manager = new SessionManager(undefined, null, {
        mcpIdentityContexts: new Map([["userapi", new Set(["user"])]]),
        mcpCredentialTargets: new Map([["userapi", "userapi"]]),
        identityMcpRelay: () => relay,
        agentMcpServers: { reader: { userapi: USER_API }, assistant: { userapi: USER_API }, analyst: {} },
        agentPromptLookup: { reader: agentEntry("reader"), analyst: agentEntry("analyst"), assistant: agentEntry("assistant") },
        ...(check ? { runAsMeAgentEligibility: (agent) => { checked.push(`${agent.name} ${agent.identityId}`);
            return agent.identityId === "default" ? { eligible: true, blockers: [], warnings: [] } : ELIGIBILITY[agent.name] ?? null; } } : {}),
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        // What each CLI server stands for (a STDIO server reaches the CLI as the host shim with a ticket).
        configs.push({ ...config, ...(config.mcpServers ? { mcpServers: cliMcpView(manager, config.mcpServers) } : {}) });
        fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c), deleteSession: async () => {} });
    manager.setSessionCatalog({
        // The MCP caller is the row's bound name under its built-in provider pin (bindingOf), never its mode.
        getSessionIdentity: async (id) => ROWS[id] ? { mode: ROWS[id], provider: ROWS[id] === "user" ? "test" : null,
            subject: ROWS[id] === "user" ? "alice" : null, rootSessionId: id === "id-child" ? "id-root" : id,
            identity: ROWS[id], binding: ROWS[id] === "user" ? "owner-token-broker" : "ambient" } : null,
        getSession: async (id) => ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null,
        recordEvents: async () => {},
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, opened, checked };
}

const refused = (name) => (err) => {
    assert.ok(err instanceof IdentitySessionError, `IdentitySessionError, got ${err?.name}: ${err?.message}`);
    assert.equal(err.code, IDENTITY_SESSION_DENIED);
    assert.match(err.message, new RegExp(`^This identity is not available for ${name}\\.`));
    return true;
};

test("binding an agent in a Run-as-me tree re-checks eligibility: an ineligible root or child is refused with its blockers", async (t) => {
    const { manager, configs, checked } = managerFixture(t);
    await assert.rejects(manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "assistant" }, { turnIndex: 0 }), (err) => {
        refused("assistant")(err);
        assert.match(err.message, /Off for this identity: create_work_pod \(uses the deployment's own credentials\)/);
        return true;
    });
    await assert.rejects(manager.getOrCreate("id-child", { toolNames: [], boundAgentName: "assistant" }, { turnIndex: 0 }), refused("assistant"));
    assert.equal(configs.length, 0, "nothing was opened");
    await manager.getOrCreate("m-root", { toolNames: [], boundAgentName: "assistant" }, { turnIndex: 0 });
    assert.equal(configs.length, 1, "a default session binds the same agent: its tools work there");
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.deepEqual(checked, ["assistant user", "assistant user", "assistant default"], "each session is checked for its own identity; Generic is not checked");
});

test("an eligible agent as you keeps the user-token server its allowedAgents admit; one outside it gets none and opens no relay", async (t) => {
    const { manager, configs, opened } = managerFixture(t);
    await manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "reader" }, { turnIndex: 0 });
    assert.ok(configs.at(-1).mcpServers?.userapi?.env?.PILOTSWARM_IDENTITY_RELAY_TICKET, "reader runs the user server as you, through the relay");
    assert.ok(opened.some((o) => o.sessionId === "id-root" && o.server === "userapi" && o.credentialTarget === "userapi"));
    await manager.dropWarmSession("id-root");
    opened.length = 0;
    await manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "analyst" }, { turnIndex: 0 });
    assert.equal(Object.hasOwn(configs.at(-1).mcpServers ?? {}, "userapi"), false);
    assert.equal(opened.some((o) => o.server === "userapi"), false, "no relay for the user server and no token request");
});

test("an agent outside allowedAgents cannot attach the user-token server", () => {
    const source = { id: "static:app", name: "app", source: "static", revision: "r", scope: "shared", tools: new Map(), artifacts: [],
        mcpServers: { userapi: { ...USER_API, allowedAgents: ["reader"] } } };
    const selection = [{ sourceId: "static:app", tools: [], mcpServers: ["userapi"] }];
    const out = bindCapabilities([source], null, selection, [], {}, { name: "analyst" });
    assert.deepEqual(Object.keys(out.mcpServers), []);
    assert.deepEqual(out.unavailable, ["static:app"]);
    assert.throws(() => bindCapabilities([source], null, selection, [], {}, { name: "analyst" }, true), /restricted to an authorized bound agent/);
    assert.deepEqual(Object.keys(bindCapabilities([source], null, selection, [], {}, { name: "reader" }).mcpServers), ["userapi"]);
});

test("spawning a named child in a Run-as-me tree uses the same check before the child exists", async (t) => {
    const { manager } = managerFixture(t);
    await assert.rejects(manager.assertRunAsMeChildAgent("id-root", { name: "assistant" }), refused("assistant"));
    await assert.rejects(manager.captureSpawnTools("id-root", { toolNames: [] }, undefined, undefined, { name: "assistant" }), refused("assistant"));
    await manager.assertRunAsMeChildAgent("id-root", { name: "reader" });
    await manager.assertRunAsMeChildAgent("id-root", null);
    await manager.assertRunAsMeChildAgent("m-root", { name: "assistant" });
    await manager.captureSpawnTools("id-root", { toolNames: [] }, undefined, undefined, { name: "reader" });
});

test("without the worker's check, an agent in a Run-as-me tree is refused (fail closed); Generic still runs", async (t) => {
    const { manager, configs } = managerFixture(t, { check: false });
    await assert.rejects(manager.getOrCreate("id-root", { toolNames: [], boundAgentName: "reader" }, { turnIndex: 0 }), refused("reader"));
    await assert.rejects(manager.assertRunAsMeChildAgent("id-root", { name: "reader" }), refused("reader"));
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(configs.length, 1);
});
