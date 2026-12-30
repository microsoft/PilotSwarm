/**
 * Security checks for identity sessions:
 * - An identity session is offered only its own session-tree tools. CLI built-ins (shell, files, web), MCP
 *   servers, custom agents, artifacts and cross-session tools are not offered, and any permission request for them is
 *   refused. A managed session is unchanged.
 * - Flag off: an existing identity session does not run, warm or cold; a catalog that cannot report identities refuses.
 * - The direct SDK paths (PilotSwarmManagementClient, PilotSwarmClient) queue nothing for an identity
 *   session unless the caller passes its owner or a session of its own tree. Sender attribution is not authorization.
 *
 * Run: node --test test/unit/identity-sessions-hardening.test.mjs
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
import * as toolPolicy from "../../dist/identity-tool-policy.js";
import { attachIdentityToolDelegates } from "../../dist/identity-user-fetch.js";
import { declaresNoIdentityLookup } from "../helpers/identity-mode.mjs";
import { declareRunAsMeToolAccess, identityRegistryFor, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { declareToolIdentity, validateToolIdentityDeclarations } from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

// These cases cover an isolating rule and an identity that declares canvas KV, canvas apps and facts off; the defaults are
// open and on.
useRunAsMeRegistry(false, { interaction: "isolated", userFeatures: { canvasKv: false, canvasApps: false, facts: "off" } });

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };
const CAROL = { provider: "test", subject: "carol" };

const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE },
    "ida2-root": { root: "ida2-root", mode: "user", owner: ALICE },
    "idb-root": { root: "idb-root", mode: "user", owner: BOB },
    "m-alice": { root: "m-alice", mode: "default", owner: ALICE },
    "m-carol": { root: "m-carol", mode: "default", owner: CAROL },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root,
        identity: r.mode, binding: r.mode === "user" ? "owner-token-broker" : "ambient" };
};
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ROWS[id].owner, state: "running", status: "running", isSystem: false } : null);

function withFlag(t, value) {
    identityRegistryFor(t, value === "1" || value === "true");
}

/** A SessionManager whose Copilot transport is stubbed; each handle's config. */
function managerFixture(t, catalog) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-hardening-"));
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
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

const CMS_SCHEMA = "cms_idhard";
const identityCatalog = () => ({
    cmsSchema: CMS_SCHEMA,
    getSessionIdentity: async (id) => identityOf(id), getSession: async (id) => rowOf(id) });
const declared = (config) => (config.tools ?? []).map((tool) => tool.name);

// CLI built-ins: the shell and file tools are ordinary built-ins (no identity-only shell exclusion, Q1); the other CLI
// built-ins are stamp tools, never offered to an identity session (which has an explicit tool list).
const CLI_SHELL = ["bash", "view", "edit", "create", "glob", "grep"];
const CLI_STAMP = ["web_fetch", "task"];

test("(04a): an identity session is offered a regular session's tools minus the deny list, and the CLI shell tools only", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.ok(Array.isArray(config.availableTools), "an identity session has an explicit tool list");
    for (const name of CLI_SHELL) assert.equal(config.availableTools.includes(name), true, `${name} is offered`);
    for (const name of CLI_STAMP) assert.equal(config.availableTools.includes(name), false, `${name} is not offered`);
    assert.ok(config.availableTools.includes("store_fact") && config.availableTools.includes("spawn_agent"));
    for (const name of declared(config)) assert.ok(config.availableTools.includes(name), `${name} is declared only if offered`);
    for (const name of config.availableTools) assert.equal(toolPolicy.isIdentityDeniedTool(name), false, `${name} is not denied`);
    // A stamp tool may be offered (parity), but its handler refuses: see the hard-rule test below and identity-tool-parity.
});

test("(04a): an identity session has no MCP server, custom agent or file hook; it allows the shell and file kinds and refuses other permissions", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("ida-root", { toolNames: [], mcpServers: { remote: { type: "http", url: "https://example.invalid/mcp", tools: ["*"] } } }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.equal(config.mcpServers === undefined || Object.keys(config.mcpServers).length === 0, true, "no MCP server");
    assert.deepEqual(config.customAgents ?? [], []);
    assert.notEqual(config.enableFileHooks, true);
    assert.equal(typeof config.onPermissionRequest, "function");
    for (const request of [{ kind: "shell", fullCommandText: "id" }, { kind: "write", fileName: "/tmp/x" }]) {
        const decision = await config.onPermissionRequest(request, { sessionId: "ida-root" });
        assert.doesNotMatch(String(decision?.kind), /reject|denied/, `${request.kind}: the shell and file tools run as you`);
    }
    for (const request of [{ kind: "url", url: "https://example.invalid" },
        { kind: "mcp", serverName: "remote", toolName: "x" }, { kind: "custom-tool", toolName: "publish_agent_package" },
        { kind: "custom-tool", toolName: "zz_not_offered" }]) {
        const decision = await config.onPermissionRequest(request, { sessionId: "ida-root" });
        assert.notEqual(decision?.kind, "approved", `${request.kind} is not approved`);
        assert.match(String(decision?.kind), /reject|denied/);
    }
});

test("(04a): a managed session keeps its tools", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.at(-1);
    assert.equal(Object.hasOwn(config, "availableTools"), false);
    assert.ok(declared(config).length > 0, "a managed session declares its tools");
});

test("(registry without user): an existing identity session does not run, cold or warm", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const opened = configs.length;
    withFlag(t, undefined);
    await assert.rejects(manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 1 }), /its identity is no longer registered as it was/);
    await assert.rejects(manager.getOrCreate("ida-child", { toolNames: [] }, { turnIndex: 0 }), /its identity is no longer registered as it was/);
    assert.equal(configs.length, opened, "no Copilot session was opened");
});

test("(flag off/on): a catalog that cannot report identities preserves managed sessions only while identity is off", async (t) => {
    withFlag(t, undefined);
    const off = managerFixture(t, declaresNoIdentityLookup({ getSession: async (id) => rowOf(id) }));
    await off.manager.getOrCreate("m-root", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(off.configs.length, 1);
    withFlag(t, "1");
    const on = managerFixture(t, declaresNoIdentityLookup({ getSession: async (id) => rowOf(id) }));
    await assert.rejects(on.manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 }), /cannot report identity/);
    assert.equal(on.configs.length, 0);
});

function managementFixture() {
    const client = Object.create(PilotSwarmManagementClient.prototype);
    const enqueued = [];
    client._started = true;
    client._assertSessionNotDetached = async () => "null";
    client._catalog = {
        ...NO_SANDBOX,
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

test("(04b): the management client queues nothing for an identity session without owner or same-tree access", async (t) => {
    withFlag(t, "1");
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

test("(04b): an unresolved identity session (identity not registered) is refused for every caller, the owner included; nothing is queued", async (t) => {
    withFlag(t, undefined);
    for (const access of [undefined, { owner: ALICE }, { sessionId: "ida-child" }, { owner: BOB }]) {
        const { client, enqueued } = managementFixture();
        await assert.rejects(client.sendCommand("ida-root", COMMAND, { identityAccess: access }), /could not be established/);
        await assert.rejects(client.sendMessage("ida-root", "hi", { identityAccess: access }), /could not be established/);
        assert.deepEqual(enqueued, []);
    }
});

test("(04b): the owner and the identity session's own tree still reach it", async (t) => {
    withFlag(t, "1");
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

test("(04b): the SDK client refuses spawn-under an identity session from a foreign caller with no effect", async () => {
    const created = [];
    const client = Object.create(PilotSwarmClient.prototype);
    client._catalog = {
        ...NO_SANDBOX,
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
// A platform stamp tool and application tools that declare `identityCredential: "stamp"`. A tool that declares "user"
// is not here; in an identity tree it runs only as the owner (or refuses).
const APP_STAMP_TOOLS = ["example_stamp_tool", "example_stamp_mailer", "example_stamp_pod"];
const STAMP_TOOLS = ["write_artifact", ...APP_STAMP_TOOLS];
const stampRegistry = () => new Map(STAMP_TOOLS.map((name) => [name, {
    name, description: name, parameters: { type: "object", properties: {} }, handler: async () => ({ ran: name }),
    ...(APP_STAMP_TOOLS.includes(name) ? { identityCredential: "stamp" } : {}),
}]));
/** The application's tool that acts as the user. */
const USER_TOOL = "example_rest";
const userTool = (extra = {}) => ({ name: USER_TOOL, description: "owner token", parameters: { type: "object", properties: {} },
    identityCredential: "user", handler: async () => ({}), ...extra });
// Registered as a worker registers its static tools (the declarations; no delegate on this worker).
attachIdentityToolDelegates([...stampRegistry().values(), userTool()], null);

test("(hard rule): no stamp-credential tool runs in an identity root or child; each refuses as a tool result", async (t) => {
    withFlag(t, "1");
    for (const name of STAMP_TOOLS) assert.equal(toolPolicy.toolCredentialClass(name), "stamp", `${name} is stamp`);
    declareRunAsMeToolAccess({ stampTools: APP_STAMP_TOOLS });
    const { manager, configs } = managerFixture(t, identityCatalog());
    manager.setToolRegistry(stampRegistry());
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames: STAMP_TOOLS }, { turnIndex: 0 });
        const config = configs.at(-1);
        assert.ok(Array.isArray(config.availableTools), `${id} has a closed available tool list`);
        assert.deepEqual(Object.keys(config.mcpServers ?? {}), [], `${id} has no MCP server`);
        const offered = (config.tools ?? []).filter((tool) => config.availableTools.includes(tool.name));
        const guarded = identitySessions.guardIdentitySessionToolHandlers(offered, { durableSessionId: id, treeCanvasEnabled: true,
            treeWorkflowsEnabled: true }, id === "ida-root" ? "root" : "sub-agent");
        for (const tool of guarded.filter((tool) => STAMP_TOOLS.includes(tool.name))) {
            const result = await tool.handler({}, { sessionId: id });
            assert.notDeepEqual(result, { ran: tool.name }, `${id}: ${tool.name} never runs`);
            assert.equal(result?.code, "IDENTITY_USER_AUTH_UNAVAILABLE", `${id}: ${tool.name} refuses: ${JSON.stringify(result)}`);
            assert.equal(result?.resultType, "failure");
        }
    }
    // The same registry gives a managed session its declared stamp tools (the fixture's plain "write_artifact" is not the
    // built-in and has no row, so it is offered to nobody).
    await manager.getOrCreate("m-alice", { toolNames: STAMP_TOOLS }, { turnIndex: 0 });
    assert.ok(APP_STAMP_TOOLS.every((name) => declared(configs.at(-1)).includes(name)));
});


test("(hard rule): a stamp-credential tool handler refuses at execution time in an identity session", async () => {
    const guard = identitySessions.guardIdentitySessionToolHandlers;
    assert.equal(typeof guard, "function", "an execution-time guard exists");
    const ran = [];
    // A user-credential tool without the worker's trusted user-token delegate refuses too (never the cluster identity),
    // and an undeclared application tool is stamp (fail closed).
    const tools = [...STAMP_TOOLS, USER_TOOL, "example_undeclared_tool", "draw_canvas", "store_fact"].map((name) => ({ name, handler: async () => { ran.push(name); return "ok"; } }));
    // Refusals are failure tool results that carry the code (a thrown error is hidden by the Copilot SDK).
    // asRejection checks that shape and rethrows only its code, so the refusal assertions below hold; a throw fails.
    const asRejection = (tool) => ({ ...tool, handler: async (...args) => {
        let result;
        try { result = await tool.handler(...args); } catch { assert.fail(`${tool.name} threw instead of returning a failure result`); }
        assert.equal(result?.resultType, "failure", `${tool.name} returns a failure result: ${JSON.stringify(result)}`);
        throw Object.assign(new Error(String(result.code)), { code: result.code });
    } });
    const guarded = guard(tools).map(asRejection);
    assert.deepEqual(guarded.map((tool) => tool.name), tools.map((tool) => tool.name));
    // Each refusal carries its class's code: no delegate for the user tool, canvas off for draw_canvas, facts off for
    // store_fact, and the stamp refusal for every stamp-credential or unclassified tool.
    const expected = { [USER_TOOL]: "IDENTITY_SESSION_DENIED", draw_canvas: "IDENTITY_TOOL_NOT_SUPPORTED", store_fact: "IDENTITY_FACTS_DISABLED" };
    for (const tool of guarded) {
        const code = expected[tool.name] ?? "IDENTITY_USER_AUTH_UNAVAILABLE";
        await assert.rejects(tool.handler({}, { sessionId: "ida-root" }), (err) => err?.code === code, `${tool.name} refuses with ${code}`);
    }
    assert.deepEqual(ran, [], "no stamp-credential or fact handler ran");
    // The shell and file tools are not stamp tools: their handlers run (no identity-only shell exclusion).
    const [shell] = guard([{ name: "bash", handler: async () => { ran.push("bash"); return "ok"; } }]);
    assert.equal(await shell.handler({}, { sessionId: "ida-root" }), "ok");
    assert.deepEqual(ran, ["bash"]);
});

test("a guarded refusal shows its code to the model and never echoes arguments", async () => {
    const guard = identitySessions.guardIdentitySessionToolHandlers;
    const canaryToken = "eyJhbGciOiJSUzI1NiJ9.eyJjYW5hcnkiOiJnYXA2In0.c2lnbmF0dXJlLWNhbmFyeQ";
    const canaryKey = "Q0FOQVJZLURFSy1HQVA2LTAwMDAwMDAwMDAwMDAwMDA=";
    const guarded = guard([USER_TOOL, "facts_search", "store_fact"].map((name) => ({ name, handler: async () => "ran" })));
    for (const tool of guarded) {
        let result;
        try { result = await tool.handler({ token: canaryToken, key: canaryKey, authorization: `Bearer ${canaryToken}` }, { sessionId: "ida-root" }); }
        catch (err) { result = { thrown: true }; }
        assert.equal(result?.resultType, "failure", `${tool.name} returns, does not throw`);
        assert.match(String(result.textResultForLlm), /^IDENTITY_(SESSION_DENIED|FACTS_DISABLED|USER_AUTH_UNAVAILABLE): /);
        assert.equal(typeof result.error, "string");
        const text = JSON.stringify(result);
        assert.equal(text.includes(canaryToken), false, `${tool.name} result has no token`);
        assert.equal(text.includes(canaryKey), false, `${tool.name} result has no key`);
        assert.equal(/Bearer|eyJ/.test(text), false, `${tool.name} result has no credential pattern`);
    }
});

test("a registered owner-token tool is offered to identity sessions only", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    declareRunAsMeToolAccess({ tools: [USER_TOOL] });
    manager.setToolRegistry(new Map([[USER_TOOL, userTool()]]), { staticNames: new Set([USER_TOOL]) });
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        assert.ok(declared(config).includes(USER_TOOL), `${id} declares the user-credential tool`);
        assert.ok(config.availableTools.includes(USER_TOOL), `${id} is offered the user-credential tool`);
    }
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(declared(configs.at(-1)).includes(USER_TOOL), false, "a managed session gets the tool only by asking for it, as before");
});

test("(owner tool contract): every tool a Run-as-me session is offered is offered to a regular session with the same name and input schema", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, identityCatalog());
    declareRunAsMeToolAccess({ tools: [USER_TOOL], stampTools: APP_STAMP_TOOLS });
    const registry = stampRegistry();
    registry.set(USER_TOOL, userTool({
        description: "Call the Example API.",
        parameters: { type: "object", properties: { item: { type: "string" }, path: { type: "string" }, method: { type: "string" } }, required: ["item", "path"] },
    }));
    manager.setToolRegistry(registry, { staticNames: new Set(registry.keys()) });
    const toolNames = [...registry.keys()];
    await manager.getOrCreate("m-alice", { toolNames }, { turnIndex: 0 });
    const regular = new Map((configs.at(-1).tools ?? []).map((tool) => [tool.name, tool]));
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames }, { turnIndex: 0 });
        const config = configs.at(-1);
        const offered = (config.tools ?? []).filter((tool) => config.availableTools.includes(tool.name));
        assert.ok(offered.some((tool) => tool.name === USER_TOOL), `${id} is offered the user-credential tool`);
        for (const tool of offered) {
            assert.ok(regular.has(tool.name), `${id}: ${tool.name} is also offered to a regular session`);
            assert.deepEqual(tool.parameters, regular.get(tool.name).parameters, `${id}: ${tool.name} has the same input schema`);
        }
        assert.equal(offered.some((tool) => /_as_me$/.test(tool.name)), false, `${id} has no _as_me variant`);
    }
});

test("T2.3 (IDENT-MANIFEST): a tool whose row hides it from the caller is neither declared nor offered, fresh or resumed; an undeclared deployment tool is hidden from every caller", async (t) => {
    withFlag(t, "1");
    const UNDECLARED = "example_undeclared_tool";
    declareToolIdentity(`tool:${USER_TOOL}`, { visibleTo: ["user"], runAs: "inherit" });
    const builtins = [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
    validateToolIdentityDeclarations({ builtins, tools: [USER_TOOL, UNDECLARED],
        toolScopeOverrides: { bash: ["default"], store_fact: ["default"] } });
    const { manager, configs } = managerFixture(t, identityCatalog());
    const plain = { name: UNDECLARED, description: "Example tool without a row.", parameters: { type: "object", properties: {} }, handler: async () => "ran" };
    manager.setToolRegistry(new Map([[USER_TOOL, userTool()], [UNDECLARED, plain]]), { staticNames: new Set([USER_TOOL, UNDECLARED]) });
    for (const pass of ["fresh", "resumed"]) {
        if (pass === "resumed") for (const id of ["ida-root", "m-alice"]) await manager.dropWarmSession(id);
        await manager.getOrCreate("ida-root", { toolNames: [UNDECLARED] }, { turnIndex: 0 });
        const user = configs.at(-1);
        assert.ok(declared(user).includes(USER_TOOL) && user.availableTools.includes(USER_TOOL), `${pass}: user sees its tool`);
        for (const name of ["bash", "store_fact", UNDECLARED]) {
            assert.equal(declared(user).includes(name), false, `${pass}: ${name} is not declared to user`);
            assert.equal(user.availableTools.includes(name), false, `${pass}: ${name} is not offered to user`);
            assert.ok(user.excludedTools.includes(name), `${pass}: ${name} is excluded for user`);
        }
        assert.ok(user.availableTools.includes("view"), `${pass}: user keeps the other shell tools`);
        await manager.getOrCreate("m-alice", { toolNames: [USER_TOOL, UNDECLARED] }, { turnIndex: 0 });
        const def = configs.at(-1);
        assert.ok(declared(def).includes("store_fact"), `${pass}: default keeps store_fact`);
        assert.equal(def.excludedTools.includes("bash"), false, `${pass}: default keeps bash`);
        for (const name of [USER_TOOL, UNDECLARED]) {
            assert.equal(declared(def).includes(name), false, `${pass}: ${name} is not declared to default`);
            assert.ok(def.excludedTools.includes(name), `${pass}: ${name} is excluded for default`);
        }
    }
});
