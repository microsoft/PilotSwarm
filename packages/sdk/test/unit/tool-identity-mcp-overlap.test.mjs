/**
 * Overlapping MCP server names in the tool identity check (row 11/15 follow-up).
 *
 * The CLI names an MCP tool "<server>-<tool>" in the pre-tool hook, without the server. With two servers whose names
 * overlap by prefix ("ado" and "ado-rest", "geneva" and "geneva-metrics"), one CLI name can start with both. A tool of
 * one server must be decided on that server's own "mcp:<server>/<method>" row only, never on the other server's rows,
 * in both directions: a narrow server does not inherit a wide one's callers, and a wide server does not refuse a narrow
 * one's tool. The relay and the MCP-call hook name the server exactly; this file covers the pre-tool hook, which tells
 * them apart by the exact declared (server, method) pairs: no longest-prefix tie-break, and a name two servers both
 * declare a matching pair for is refused as ambiguous (MCP_TOOL_UNDECLARED).
 *
 * Only the CLI edge is fake (the hook inputs and the created session); the registry, the declarations, the hook
 * decision and the session manager's hook wiring are the real code.
 *
 * Run: node --test test/unit/tool-identity-mcp-overlap.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    declareToolIdentity, declareMcpToolIdentities, validateToolIdentityDeclarations, validateMcpToolIdentities,
} from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { SessionManager } from "../../dist/session-manager.js";
import { guardToolIdentityHandlers, toolIdentityHookDecision } from "../../dist/tool-identity-check.js";
import { publishTestMcpCatalog } from "../helpers/identity-registry.mjs";

// The servers as a worker defines them. "ado" admits the reader and "ado-rest" does not (the short name is the wide
// one); "geneva-metrics" admits the reader and "geneva" does not (the long name is the wide one). Each tool list is
// what the CLI offers of that server; some tool names start with the other server's name or its remainder.
const SERVERS = {
    "ado": { type: "http", url: "https://mcp.example.com/ado", tools: ["rest-list"] },
    "ado-rest": { type: "http", url: "https://mcp.example.com/ado-rest", tools: ["ado-list"] },
    "geneva": { type: "http", url: "https://mcp.example.com/geneva", tools: ["metrics-query"] },
    "geneva-metrics": { type: "http", url: "https://mcp.example.com/geneva-metrics", tools: ["geneva_metrics_query"] },
};
const NAMES = Object.keys(SERVERS);
/** A session's trusted MCP servers: a deployment server's canonical id is its own name. */
const sessionServers = (names) => new Map(names.map((name) => [name, name]));

// Each call: the server that really owns the tool, the CLI's name for it, and the reader's expected outcome (its own
// server's row).
const CALLS = [
    { server: "ado", tool: "rest-list", cli: "ado-rest-list", reader: true },
    { server: "ado-rest", tool: "ado-list", cli: "ado-rest-ado-list", reader: false },
    { server: "geneva", tool: "metrics-query", cli: "geneva-metrics-query", reader: false },
    { server: "geneva-metrics", tool: "geneva_metrics_query", cli: "geneva-metrics-geneva_metrics_query", reader: true },
];

// "geneva-report" admits the reader, "geneva" does not; "ado-admin" refuses the reader, "ado" admits it.
const DEPLOYMENT_TOOLS = ["geneva-report", "ado-admin"];

function setup() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    // One row per offered method: ado's and geneva-metrics' admit the reader; ado-rest's and geneva's the default only.
    declareMcpToolIdentities({
        "ado": { tools: { "rest-list": { visibleTo: ["default", "reader"], runAs: "inherit" } } },
        "ado-rest": { tools: { "ado-list": { visibleTo: ["default"], runAs: "inherit" } } },
        "geneva": { tools: { "metrics-query": { visibleTo: ["default"], runAs: "inherit" } } },
        "geneva-metrics": { tools: { geneva_metrics_query: { visibleTo: ["default", "reader"], runAs: "inherit" } } },
    });
    // Deployment tools whose names start with an MCP server's name (row 11 known gap): each has its own declaration,
    // the opposite of the server it collides with.
    declareToolIdentity("tool:geneva-report", { visibleTo: ["default", "reader"], runAs: "inherit" });
    declareToolIdentity("tool:ado-admin", { visibleTo: ["default"], runAs: "inherit" });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
        tools: DEPLOYMENT_TOOLS,
        toolScopeOverrides: {},
    });
    validateMcpToolIdentities(Object.fromEntries(NAMES.map((name) => [name, { transport: "http" }])));
}

test("OVERLAP-01 the hook decision binds each tool to its own server's row, in both directions, whatever the order", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    for (const names of [NAMES, [...NAMES].reverse()]) {
        for (const call of CALLS) {
            const decision = toolIdentityHookDecision({ toolName: call.cli, mcpServers: sessionServers(names), callerIdentityId: "reader" });
            assert.equal(decision?.binding ?? decision?.code, call.reader ? `mcp:${call.server}/${call.tool}` : "TOOL_CALLER_DENIED", `${call.cli} (${names.join(",")})`);
            assert.equal(decision.ok, call.reader, `${call.cli}: the reader gets ${call.server}'s answer`);
            const asDefault = toolIdentityHookDecision({ toolName: call.cli, mcpServers: sessionServers(names), callerIdentityId: "default" });
            assert.equal(asDefault.binding, `mcp:${call.server}/${call.tool}`, `${call.cli}: decided on ${call.server}'s row`);
        }
    }
});

test("OVERLAP-02 a name both overlapping servers declare a matching pair for is given to neither: refused as ambiguous", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    // "wit" declares "rest-list" and "list", "wit-rest" declares "list": "wit-rest-list" is wit's "rest-list" or
    // wit-rest's "list"; the name alone cannot say which, so the pre-tool hook refuses it (no longest-prefix tie-break).
    const row = { visibleTo: ["default", "reader"], runAs: "inherit" };
    declareMcpToolIdentities({ "wit": { tools: { "rest-list": row, list: row } }, "wit-rest": { tools: { list: row } } });
    for (const names of [["wit", "wit-rest"], ["wit-rest", "wit"]]) {
        for (const caller of ["reader", "default"]) {
            const ambiguous = toolIdentityHookDecision({ toolName: "wit-rest-list", mcpServers: sessionServers(names), callerIdentityId: caller });
            assert.equal(ambiguous?.code, "MCP_TOOL_UNDECLARED", `${caller} (${names.join(",")}): ${JSON.stringify(ambiguous)}`);
            assert.match(ambiguous.message, /ambiguous/);
        }
        // A name only one of them can carry is still decided on that server's row.
        const decision = toolIdentityHookDecision({ toolName: "wit-list", mcpServers: sessionServers(names), callerIdentityId: "reader" });
        assert.equal(decision.binding, "mcp:wit/list");
        // A name both servers prefix but neither declares a matching pair for: undeclared.
        const none = toolIdentityHookDecision({ toolName: "wit-rest-delete", mcpServers: sessionServers(names), callerIdentityId: "default" });
        assert.equal(none?.code, "MCP_TOOL_UNDECLARED");
    }
    // With only one of the two servers in the session, the same name is that server's exact pair.
    assert.equal(toolIdentityHookDecision({ toolName: "wit-rest-list", mcpServers: sessionServers(["wit-rest"]), callerIdentityId: "reader" }).binding, "mcp:wit-rest/list");
    assert.equal(toolIdentityHookDecision({ toolName: "wit-rest-list", mcpServers: sessionServers(["wit"]), callerIdentityId: "reader" }).binding, "mcp:wit/rest-list");
});

test("OVERLAP-05 a deployment tool named '<server>-...' is not the hook's: it is never bound to that server's row", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    // The session holds a handler for the name, whatever the servers declare.
    for (const caller of ["reader", "default"]) {
        for (const name of DEPLOYMENT_TOOLS) {
            assert.equal(toolIdentityHookDecision({ toolName: name, mcpServers: sessionServers(NAMES), sessionToolNames: DEPLOYMENT_TOOLS, callerIdentityId: caller }),
                null, `${name} (${caller}): decided by its handler guard, not by an MCP server's row`);
        }
    }
});

// ── Through the real SessionManager ─────────────────────────────────

const ROWS = { "r-root": "reader", "d-root": "default" };

function managerFixture(t) {
    setup();
    const home = mkdtempSync(join(tmpdir(), "ps-tool-identity-overlap-"));
    const configs = [];
    publishTestMcpCatalog(SERVERS);
    // Each server's members (its identityContexts, exact ids): both registered identities, so only the per-method rows decide.
    const manager = new SessionManager(undefined, null, { baseMcpServers: SERVERS,
        mcpIdentityContexts: new Map(NAMES.map((name) => [name, new Set(["default", "reader"])])) }, home);
    const handled = [];
    const tools = DEPLOYMENT_TOOLS.map((name) => ({
        name, description: `Example ${name}.`, parameters: { type: "object", properties: {} },
        handler: async (_args, invocation) => { handled.push([name, invocation?.callerIdentityId]); return { ok: true }; },
    }));
    manager.setToolRegistry(new Map(tools.map((tool) => [tool.name, tool])), { staticNames: new Set(DEPLOYMENT_TOOLS) });
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c),
        deleteSession: async () => {} });
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => ROWS[id] ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: ROWS[id], binding: "ambient" } : null,
        getSession: async (id) => ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running",
            status: "running", isSystem: false } : null,
    });
    const inner = { pre: [], mcp: [] };
    const hooks = {
        onPreToolUse: async (input) => { inner.pre.push(input.toolName); return undefined; },
        onPreMcpToolCall: async (input) => { inner.mcp.push(`${input.serverName}/${input.toolName}`); return undefined; },
    };
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
        resetIdentityRegistryForTests();
    });
    const openSession = async (sessionId) => {
        manager.setConfig(sessionId, { hooks });
        await manager.getOrCreate(sessionId, { toolNames: DEPLOYMENT_TOOLS }, { turnIndex: 0 });
        return configs.at(-1);
    };
    return { inner, handled, tools, open: openSession };
}

/** One MCP tool call as the CLI makes it: the pre-tool hook with its CLI name, then the MCP-call hook with the server. */
async function callTool(config, call, sessionId) {
    const pre = await config.hooks.onPreToolUse({ toolName: call.cli, toolArgs: {}, sessionId, timestamp: Date.now(), cwd: "/" }, { sessionId });
    if (pre?.permissionDecision === "deny") return { refusedAt: "pre", reason: pre.permissionDecisionReason };
    try {
        await config.hooks.onPreMcpToolCall({ serverName: call.server, toolName: call.tool, arguments: {}, sessionId }, { sessionId });
    } catch (error) {
        return { refusedAt: "mcp", reason: String(error?.message) };
    }
    return { refusedAt: null };
}

test("OVERLAP-03 a reader session: each tool gets its own server's answer at both hooks; a refusal comes first, at the pre-tool hook", async (t) => {
    const fx = managerFixture(t);
    const config = await fx.open("r-root");
    assert.deepEqual(Object.keys(config.mcpServers ?? {}).sort(), ["ado", "geneva-metrics"], "only the servers that admit the reader are offered");
    for (const call of CALLS) {
        const outcome = await callTool(config, call, "r-root");
        if (call.reader) {
            assert.deepEqual(outcome, { refusedAt: null }, `${call.cli}: ${call.server} admits the reader`);
        } else {
            assert.equal(outcome.refusedAt, "pre", `${call.cli}: refused before any other hook (${JSON.stringify(outcome)})`);
            assert.match(outcome.reason, /^TOOL_CALLER_DENIED: /);
        }
    }
    assert.deepEqual(fx.inner.pre, ["ado-rest-list", "geneva-metrics-geneva_metrics_query"], "the application hook saw only the admitted calls");
    assert.deepEqual(fx.inner.mcp, ["ado/rest-list", "geneva-metrics/geneva_metrics_query"]);
});

test("OVERLAP-04 a default session: every server is offered and every tool of each passes both hooks", async (t) => {
    const fx = managerFixture(t);
    const config = await fx.open("d-root");
    assert.deepEqual(Object.keys(config.mcpServers ?? {}).sort(), [...NAMES].sort());
    for (const call of CALLS) assert.deepEqual(await callTool(config, call, "d-root"), { refusedAt: null }, call.cli);
    assert.deepEqual(fx.inner.mcp, CALLS.map((call) => `${call.server}/${call.tool}`));
});

test("OVERLAP-06 a reader session: a deployment tool named '<server>-...' is never decided on that server's row; a held one passes the pre-tool hook and gets its own declaration's answer at its handler", async (t) => {
    const fx = managerFixture(t);
    const config = await fx.open("r-root");
    const pre = (name) => config.hooks.onPreToolUse({ toolName: name, toolArgs: {}, sessionId: "r-root", timestamp: Date.now(), cwd: "/" }, { sessionId: "r-root" });
    // geneva-report is visible to the reader, so the session holds its handler: not the hook's (geneva's row would refuse).
    const report = await pre("geneva-report");
    assert.notEqual(report?.permissionDecision, "deny", `geneva-report: not decided on an MCP server's row (${JSON.stringify(report)})`);
    // ado-admin is hidden from the reader, so the session holds no handler for it: "ado-admin" then names ado's method
    // "admin", which has no row: refused as undeclared, not admitted by ado's "rest-list" row (which admits the reader).
    const hidden = await pre("ado-admin");
    assert.equal(hidden?.permissionDecision, "deny", JSON.stringify(hidden));
    assert.match(hidden.permissionDecisionReason, /^MCP_TOOL_UNDECLARED: /);
    assert.deepEqual(fx.inner.pre, ["geneva-report"], "the application hook saw only the held tool's call");
    // The handler guard (the same one the session registers its tools through, covered end to end by
    // tool-identity-check.test.mjs) decides on the tool's own declaration: geneva-report admits the reader, ado-admin not.
    const guarded = guardToolIdentityHandlers(fx.tools, { resolveCaller: async () => "reader" });
    const byName = (name) => guarded.find((tool) => tool.name === name);
    assert.deepEqual(await byName("geneva-report").handler({}, { sessionId: "r-root", toolCallId: "c1" }), { ok: true });
    const admin = await byName("ado-admin").handler({}, { sessionId: "r-root", toolCallId: "c2" });
    assert.equal(admin?.code, "TOOL_CALLER_DENIED", JSON.stringify(admin));
    assert.deepEqual(fx.handled, [["geneva-report", "reader"]], "only the admitted handler ran, with the trusted caller");
});
