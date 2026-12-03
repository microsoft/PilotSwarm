/**
 * WO-SEC-6 (Security review of identity sessions S1):
 * - IDS-SEC-04a: an identity session is offered only its own session-tree tools. CLI built-ins (shell, files, web), MCP
 *   servers, custom agents, artifacts and cross-session tools are not offered, and any permission request for them is
 *   refused. A managed session is unchanged.
 * - Flag off: an existing identity session does not run, warm or cold; a catalog that cannot report identities refuses.
 * - IDS-SEC-04b: the direct SDK paths (PilotSwarmManagementClient, PilotSwarmClient) queue nothing for an identity
 *   session unless the caller passes its owner or a session of its own tree. Sender attribution is not authorization.
 *
 * Run: node --test test/unit/identity-sessions-sec6.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { PilotSwarmClient } from "../../dist/client.js";
import * as identitySessions from "../../dist/identity-sessions.js";
const { IDENTITY_SESSION_TOOL_ALLOWLIST } = identitySessions;

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };
const CAROL = { provider: "test", subject: "carol" };

const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE },
    "ida2-root": { root: "ida2-root", mode: "user", owner: ALICE },
    "idb-root": { root: "idb-root", mode: "user", owner: BOB },
    "m-alice": { root: "m-alice", mode: "managed", owner: ALICE },
    "m-carol": { root: "m-carol", mode: "managed", owner: CAROL },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root };
};
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ROWS[id].owner, state: "running", status: "running", isSystem: false } : null);

function withFlag(t, value) {
    const before = process.env[FLAG];
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    t.after(() => {
        if (before === undefined) delete process.env[FLAG];
        else process.env[FLAG] = before;
    });
}

/** A SessionManager whose Copilot transport is stubbed; each handle's config. */
function managerFixture(t, catalog) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-sec6-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    if (catalog) manager.setSessionCatalog(catalog);
    // WO-SEC-11: identity admission needs a registered facts store that is ready for the catalog's pair.
    // This fake declares (fx_sec6, cms_sec6) and goes through the same pair/readiness check; it reports ready.
    const readySource = {
        // WO-SEC-12: the pair includes the store identity (WO-SEC-13: reported live with readiness);
        // the catalog below answers the same triple.
        identityPair: () => ({ factsSchema: "fx_sec6", cmsSchema: CMS_SCHEMA }),
        identityReadiness: async () => ({ ready: true, reason: null, storeId: "store_sec6" }),
    };
    identitySessions.registerIdentityReadinessSource(readySource);
    t.after(async () => {
        identitySessions.unregisterIdentityReadinessSource(readySource);
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

const CMS_SCHEMA = "cms_sec6";
const identityCatalog = () => ({
    cmsSchema: CMS_SCHEMA,
    // WO-SEC-12: admission reads the catalog's full pair (store identity, bound facts schema, CMS schema).
    identityPairKey: async () => ({ storeId: "store_sec6", factsSchema: "fx_sec6", cmsSchema: CMS_SCHEMA }),
    getSessionIdentity: async (id) => identityOf(id), getSession: async (id) => rowOf(id) });
const declared = (config) => (config.tools ?? []).map((tool) => tool.name);

// Tools that run with the stamp's credentials or reach outside the session's tree.
const FORBIDDEN = ["bash", "view", "edit", "create", "glob", "grep", "web_fetch", "write_artifact", "read_artifact",
    "send_session_message", "list_sessions", "use_package", "set_session_workspace", "task"];
// WO-DEV-18: the fact, graph and skill-search tools may be offered to an identity session, but only as refusals.
const offeredAsRefusal = (name) => identitySessions.isIdentityFactsDisabledTool(name)
    && !identitySessions.IDENTITY_SESSION_CREDENTIAL_TOOLS.includes(name);

test("SEC6-01 (04a): an identity session is offered only its own session-tree tools", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.ok(Array.isArray(config.availableTools), "an identity session has an explicit tool allowlist");
    for (const name of FORBIDDEN) {
        assert.equal(config.availableTools.includes(name), false, `${name} is not offered`);
        assert.equal(declared(config).includes(name), false, `${name} is not declared`);
    }
    assert.ok(config.availableTools.includes("store_fact") && config.availableTools.includes("spawn_agent"));
    for (const name of declared(config)) assert.ok(config.availableTools.includes(name), `${name} is declared only if allowed`);
    for (const name of config.availableTools) {
        assert.ok(IDENTITY_SESSION_TOOL_ALLOWLIST.includes(name) || offeredAsRefusal(name), `${name} is allowlisted or refuses`);
    }
});

test("SEC6-02 (04a): an identity session has no MCP server, custom agent or file hook, and refuses other permissions", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("ida-root", { toolNames: [], mcpServers: { remote: { type: "http", url: "https://example.invalid/mcp", tools: ["*"] } } }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.equal(config.mcpServers === undefined || Object.keys(config.mcpServers).length === 0, true, "no MCP server");
    assert.deepEqual(config.customAgents ?? [], []);
    assert.notEqual(config.enableFileHooks, true);
    assert.equal(typeof config.onPermissionRequest, "function");
    for (const request of [{ kind: "shell", fullCommandText: "id" }, { kind: "write", fileName: "/tmp/x" }, { kind: "url", url: "https://example.invalid" },
        { kind: "mcp", serverName: "remote", toolName: "x" }, { kind: "custom-tool", toolName: "write_artifact" }]) {
        const decision = await config.onPermissionRequest(request, { sessionId: "ida-root" });
        assert.notEqual(decision?.kind, "approved", `${request.kind} is not approved`);
        assert.match(String(decision?.kind), /reject|denied/);
    }
});

test("SEC6-03 (04a): a managed session keeps its tools", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.equal(Object.hasOwn(config, "availableTools"), false);
    assert.ok(declared(config).some((name) => !IDENTITY_SESSION_TOOL_ALLOWLIST.includes(name)),
        "a managed session declares tools outside the identity allowlist");
});

test("SEC6-04 (flag off): an existing identity session does not run, cold or warm", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const opened = configs.length;
    delete process.env[FLAG];
    await assert.rejects(manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 1 }), /identity sessions are disabled/);
    await assert.rejects(manager.getOrCreate("ida-child", { toolNames: [] }, { turnIndex: 0 }), /identity sessions are disabled/);
    assert.equal(configs.length, opened, "no Copilot session was opened");
});

test("SEC6-05 (flag off/on): a catalog that cannot report identities refuses the turn", async (t) => {
    for (const flag of [undefined, "1"]) {
        withFlag(t, flag);
        const { manager, configs } = managerFixture(t, { getSession: async (id) => rowOf(id) });
        await assert.rejects(manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 }), /cannot report identity/);
        assert.equal(configs.length, 0);
    }
});

function managementFixture() {
    const client = Object.create(PilotSwarmManagementClient.prototype);
    const enqueued = [];
    client._started = true;
    client._catalog = {
        getSessionIdentity: async (id) => identityOf(id),
        getSession: async (id) => rowOf(id),
        updateSession: async () => {},
    };
    client._duroxideClient = {
        enqueueEvent: async (...args) => { enqueued.push(args); },
        getStatus: async () => ({ status: "Running" }),
        cancelInstance: async (...args) => { enqueued.push(["cancelInstance", ...args]); },
    };
    return { client, enqueued };
}

const COMMAND = { cmd: "get_info", id: "c1" };
const DENIED_ACCESS = [
    ["no access", undefined],
    ["sender attribution only", { sender: { kind: "agent", sessionId: "ida-child" } }],
    ["another user", { owner: BOB }],
    ["an admin", { owner: CAROL }],
    ["the owner's other identity tree", { sessionId: "ida2-root" }],
    ["the owner's managed session", { sessionId: "m-alice" }],
    ["an unknown session", { sessionId: "ghost" }],
];

test("SEC6-06 (04b): the management client queues nothing for an identity session without owner or same-tree access", async () => {
    for (const [label, access] of DENIED_ACCESS) {
        const { client, enqueued } = managementFixture();
        const calls = [
            ["sendMessage", () => client.sendMessage("ida-root", "hi", { identityAccess: access })],
            ["sendCommand", () => client.sendCommand("ida-root", COMMAND, { identityAccess: access })],
            ["steerSessionTurn", () => client.steerSessionTurn("ida-root", { text: "now", requestId: "r1", identityAccess: access })],
            ["stopSessionTurn", () => client.stopSessionTurn("ida-root", { requestId: "r2", identityAccess: access })],
            ["cancelSession", () => client.cancelSession("ida-root", "x", { identityAccess: access })],
            ["completeSession", () => client.completeSession("ida-root", "x", { wait: false, identityAccess: access })],
            ["deleteSession", () => client.deleteSession("ida-root", "x", { identityAccess: access })],
            ["sendAnswer", () => client.sendAnswer("ida-root", "yes", { identityAccess: access })],
        ];
        for (const [name, call] of calls) {
            await assert.rejects(call(), /identity session; only its owner can reach it/, `${name} with ${label}`);
        }
        assert.deepEqual(enqueued, [], `nothing queued with ${label}`);
    }
});

test("SEC6-07 (04b): the owner and the identity session's own tree still reach it", async () => {
    for (const access of [{ owner: ALICE }, { sessionId: "ida-child" }, { sessionId: "ida-root" }]) {
        const { client, enqueued } = managementFixture();
        await client.sendCommand("ida-root", COMMAND, { identityAccess: access });
        assert.equal(enqueued.length, 1);
    }
    // A managed session is not affected.
    const { client, enqueued } = managementFixture();
    await client.sendCommand("m-carol", COMMAND);
    assert.equal(enqueued.length, 1);
});

test("SEC6-08 (04b): the SDK client refuses spawn-under an identity session from a foreign caller with no effect", async () => {
    const created = [];
    const client = Object.create(PilotSwarmClient.prototype);
    client._catalog = {
        getSessionIdentity: async (id) => identityOf(id),
        getSession: async (id) => rowOf(id),
        createSession: async (...args) => { created.push(args); },
    };
    client.duroxideClient = { startOrchestration: async (...args) => { created.push(args); }, enqueueEvent: async (...args) => { created.push(args); } };
    for (const access of [undefined, { owner: BOB }, { owner: CAROL }, { sessionId: "ida2-root" }, { sessionId: "m-carol" }]) {
        await assert.rejects(client.createSession({ parentSessionId: "ida-root", identityAccess: access }), /Spawn under refused/);
    }
    for (const access of [undefined, { owner: BOB }, { sessionId: "m-carol" }]) {
        await assert.rejects(client.resumeSession("ida-root", { identityAccess: access }), /Resume session refused/);
        await assert.rejects(client.deleteSession("ida-root", { identityAccess: access }), /Delete session refused/);
    }
    assert.deepEqual(created, []);
});

// Owner hard rule (2026-12-02 12:42): no tool backed by the managed identity or another stamp/worker credential is
// available or executable in identity mode, for the root and every session in its tree.
const STAMP_TOOLS = ["write_artifact", "ado_rest", "send_email", "create_work_pod", "exec_in_pod"];
const stampRegistry = () => new Map(STAMP_TOOLS.map((name) => [name, {
    name, description: name, parameters: { type: "object", properties: {} }, handler: async () => ({ ran: name }),
}]));

test("SEC6-09 (hard rule): the full tool set of an identity root and child has no stamp-credential tool", async (t) => {
    withFlag(t, "1");
    const credential = identitySessions.IDENTITY_SESSION_CREDENTIAL_TOOLS ?? [];
    assert.ok(credential.length > 0, "a credential tool list exists");
    for (const name of credential) assert.equal(IDENTITY_SESSION_TOOL_ALLOWLIST.includes(name), false, `${name} is not allowlisted`);
    const { manager, configs } = managerFixture(t, identityCatalog());
    manager.setToolRegistry(stampRegistry());
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames: STAMP_TOOLS }, { turnIndex: 0 });
        const config = configs.at(-1);
        const names = new Set([...declared(config), ...(config.availableTools ?? [])]);
        assert.ok(Array.isArray(config.availableTools), `${id} has a closed available tool list`);
        for (const name of names) {
            assert.ok(IDENTITY_SESSION_TOOL_ALLOWLIST.includes(name) || offeredAsRefusal(name), `${id}: ${name} is allowlisted or refuses`);
            assert.equal(credential.includes(name), false, `${id}: ${name} is not a stamp-credential tool`);
        }
        assert.deepEqual(Object.keys(config.mcpServers ?? {}), [], `${id} has no MCP server`);
    }
    // The same registry gives a managed session its stamp tools: the cut is identity-only.
    await manager.getOrCreate("m-alice", { toolNames: STAMP_TOOLS }, { turnIndex: 0 });
    assert.ok(STAMP_TOOLS.every((name) => declared(configs.at(-1)).includes(name)));
});

test("SEC6-10 (hard rule): a stamp-credential tool handler refuses at execution time in an identity session", async () => {
    const guard = identitySessions.guardIdentitySessionToolHandlers;
    assert.equal(typeof guard, "function", "an execution-time guard exists");
    const ran = [];
    const tools = [...STAMP_TOOLS, "draw_canvas", "bash", "store_fact"].map((name) => ({ name, handler: async () => { ran.push(name); return "ok"; } }));
    const guarded = guard(tools);
    assert.deepEqual(guarded.map((tool) => tool.name), tools.map((tool) => tool.name));
    for (const tool of guarded.filter((tool) => tool.name !== "store_fact")) {
        await assert.rejects(tool.handler({}, { sessionId: "ida-root" }), (err) => err?.code === "IDENTITY_SESSION_DENIED");
    }
    // WO-DEV-18: store_fact is no longer allowed in an identity session; it refuses with its own code.
    await assert.rejects(guarded.find((tool) => tool.name === "store_fact").handler({}), (err) => err?.code === "IDENTITY_FACTS_DISABLED");
    assert.deepEqual(ran, [], "no stamp-credential or fact handler ran");
});
