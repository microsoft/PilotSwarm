/**
 * IDENT-MANIFEST step 1 (was WO-TOOL-DECL step 2): dispatch enforces each tool's identity declaration: the caller must
 * be in visibleTo, then it runs as itself (inherit) or as the declared identity.
 * - evaluateToolIdentity: the one pure decision (eligibility before execution, caller membership only, built-in
 *   replacement).
 * - The built-in inventory is static: a deployment can override a built-in that PilotSwarm defines only at start().
 * - Per-call coverage through the real SessionManager assembly: a refused caller's handler never runs, an admitted
 *   call's handler sees the trusted caller and executor ids, and every call is checked.
 *
 * Run: node --test test/unit/tool-identity-check.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as registry from "../../dist/identity-registry.js";
import * as sdk from "../../dist/index.js";
import { SessionManager } from "../../dist/session-manager.js";

const { registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    declareToolIdentity, toolIdentityDeclaration, validateToolIdentityDeclarations } = registry;

const check = await import("../../dist/tool-identity-check.js").catch((error) => ({ loadError: error }));
const evaluate = (input) => {
    assert.equal(typeof check.evaluateToolIdentity, "function", `tool-identity-check.js exports evaluateToolIdentity (${check.loadError?.message ?? "missing"})`);
    return check.evaluateToolIdentity(input);
};

const BUILTINS = ["wait", "bash", "write_artifact"];
const TOOLS = ["example", "other", "self_exact", "public_read", "closed", "no_pair"];

/** default + reader + writer, then the given declarations, sealed and validated with `overrides`. */
function setup({ declare = () => {}, overrides } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    registerIdentity({ id: "writer", label: "Writer", provider: ambientProvider() });
    declareNoInteractionPolicy();
    declare();
    sealIdentityRegistry({ env: {} });
    for (const name of BUILTINS) registry.builtinToolIdentity(name);
    validateToolIdentityDeclarations({ builtins: BUILTINS, tools: TOOLS, toolScopeOverrides: overrides });
}

const row = (binding) => toolIdentityDeclaration(binding);
const callerDenied = (caller, tool) => ({ ok: false, code: "TOOL_CALLER_DENIED", tool, callerIdentityId: caller,
    message: `Identity '${caller}' cannot call '${tool}'.` });
const plain = (value) => JSON.parse(JSON.stringify(value));
const strip = (result) => {
    const out = plain(result);
    return out.ok ? { ok: true, callerIdentityId: out.callerIdentityId, runAsIdentityId: out.runAsIdentityId }
        : Object.fromEntries(Object.entries(out).filter(([key]) => ["ok", "code", "message", "tool", "callerIdentityId", "runAsIdentityId"].includes(key)));
};

test("eligibility before execution: a listed caller with inherit or exact self runs as itself; restricted inherit runs each listed caller as itself", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:example", { visibleTo: ["reader"], runAs: "inherit" });
        declareToolIdentity("tool:self_exact", { visibleTo: ["reader"], runAs: "reader" });
        declareToolIdentity("tool:public_read", { visibleTo: ["default", "reader"], runAs: "inherit" });
    } });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "reader" });
    assert.deepEqual(strip(evaluate({ binding: row("tool:self_exact"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "reader" });
    for (const caller of ["default", "reader"]) {
        assert.deepEqual(strip(evaluate({ binding: row("tool:public_read"), callerIdentityId: caller })),
            { ok: true, callerIdentityId: caller, runAsIdentityId: caller }, `${caller}: runs as itself`);
    }
    assert.deepEqual(strip(evaluate({ binding: row("tool:public_read"), callerIdentityId: "writer" })), callerDenied("writer", "public_read"));
});

test("eligibility before execution: an unlisted caller fails, the declared executor included; [] denies everyone", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:example", { visibleTo: ["reader"], runAs: "writer" });
        declareToolIdentity("tool:public_read", { visibleTo: ["reader"], runAs: "inherit" });
        declareToolIdentity("tool:other", { visibleTo: ["reader"], runAs: "inherit" });
        declareToolIdentity("tool:closed", { visibleTo: [], runAs: "default" });
    } });
    // writer is the executor of example but is not listed: refused as a caller, no executor.
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "writer" })), callerDenied("writer", "example"));
    assert.deepEqual(strip(evaluate({ binding: row("tool:public_read"), callerIdentityId: "default" })), callerDenied("default", "public_read"));
    assert.deepEqual(strip(evaluate({ binding: row("tool:other"), callerIdentityId: "writer" })), callerDenied("writer", "other"));
    for (const caller of ["default", "reader", "writer"]) {
        assert.deepEqual(strip(evaluate({ binding: row("tool:closed"), callerIdentityId: caller })), callerDenied(caller, "closed"),
            `[] denies ${caller}`);
    }
    const denied = evaluate({ binding: row("tool:example"), callerIdentityId: "writer" });
    assert.equal(Object.hasOwn(denied, "runAsIdentityId"), false, "a caller refusal names no executor");
});

test("caller membership only: a listed caller runs as the declared identity without a pair; no tool's row grants another", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:example", { visibleTo: ["reader", "writer"], runAs: "writer" });
        declareToolIdentity("tool:other", { visibleTo: ["reader", "writer"], runAs: "reader" });
        declareToolIdentity("tool:no_pair", { visibleTo: ["reader"], runAs: "writer" });
    } });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "writer" });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "writer" })),
        { ok: true, callerIdentityId: "writer", runAsIdentityId: "writer" });
    assert.deepEqual(strip(evaluate({ binding: row("tool:other"), callerIdentityId: "writer" })),
        { ok: true, callerIdentityId: "writer", runAsIdentityId: "reader" }, "no reversed pair is needed");
    assert.deepEqual(strip(evaluate({ binding: row("tool:no_pair"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "writer" }, "no explicit pair is needed");
    // example lists writer; that does not make writer a caller of no_pair.
    assert.deepEqual(strip(evaluate({ binding: row("tool:no_pair"), callerIdentityId: "writer" })), callerDenied("writer", "no_pair"));
});

test("unknown or absent caller and an unresolved binding fail closed with the lookup error", () => {
    setup({ declare: () => declareToolIdentity("tool:example", { visibleTo: ["reader"], runAs: "inherit" }) });
    for (const caller of [null, undefined, "", "ghost"]) {
        const result = evaluate({ binding: row("tool:example"), callerIdentityId: caller });
        assert.equal(result.ok, false, `${caller}: refused`);
        assert.equal(result.code, "IDENTITY_LOOKUP_UNAVAILABLE", `${caller}: ${result.code}`);
    }
    const unresolved = evaluate({ binding: null, callerIdentityId: "reader", tool: "zz_unknown" });
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.code, "IDENTITY_LOOKUP_UNAVAILABLE");
});

test("built-in replacement: omitted admits every configured identity, [reader] admits only reader as default, both-list admits both", () => {
    setup({ overrides: { bash: ["reader"], write_artifact: ["default", "reader"] } });
    assert.deepEqual(strip(evaluate({ binding: row("builtin:wait"), callerIdentityId: "default" })),
        { ok: true, callerIdentityId: "default", runAsIdentityId: "default" });
    for (const caller of ["reader", "writer"]) {
        assert.deepEqual(strip(evaluate({ binding: row("builtin:wait"), callerIdentityId: caller })),
            { ok: true, callerIdentityId: caller, runAsIdentityId: "default" }, `${caller}: no override, every configured identity`);
    }
    assert.deepEqual(strip(evaluate({ binding: row("builtin:bash"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "default" }, "a listed caller runs as default");
    assert.deepEqual(strip(evaluate({ binding: row("builtin:bash"), callerIdentityId: "default" })), callerDenied("default", "bash"),
        "the replacement removed default");
    for (const caller of ["default", "reader"]) {
        assert.deepEqual(strip(evaluate({ binding: row("builtin:write_artifact"), callerIdentityId: caller })),
            { ok: true, callerIdentityId: caller, runAsIdentityId: "default" });
    }
    assert.deepEqual(strip(evaluate({ binding: row("builtin:write_artifact"), callerIdentityId: "writer" })), callerDenied("writer", "write_artifact"));
    setup({ overrides: { bash: [] } });
    assert.deepEqual(strip(evaluate({ binding: row("builtin:bash"), callerIdentityId: "default" })), callerDenied("default", "bash"),
        "[] admits nobody");
});

test("a deployment tool with no declaration has no row and no binding: refused for every caller, default included", () => {
    setup();
    assert.equal(row("tool:example"), null, "a missing declaration is not an omitted visibleTo list");
    assert.equal(check.toolIdentityBinding({ name: "example" }), null);
    for (const caller of ["default", "reader"]) {
        const result = evaluate({ binding: null, callerIdentityId: caller, tool: "example", undeclared: true });
        assert.equal(result.code, "TOOL_UNDECLARED", caller);
    }
});

// Built-ins PilotSwarm defines only at start() (artifact tools) or per session (facts, graph, inspect) and the CLI
// built-ins a deployment overrides for its second identity.
const OVERRIDDEN = ["write_artifact", "read_artifact", "list_artifacts", "show_artifact", "draw_canvas", "update_canvas", "read_canvas",
    "show_canvas", "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "bash", "view", "create", "edit", "grep", "glob",
    "store_fact", "read_facts", "graph_search_nodes", "read_session_info", "get_infrastructure_stats"];

test("the worker knows every built-in at construction: overrides of start()-time and per-session built-ins are accepted", (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-tool-identity-check-"));
    t.after(() => { resetIdentityRegistryForTests(); fs.rmSync(root, { recursive: true, force: true }); });
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    const overrides = Object.fromEntries(OVERRIDDEN.map((name) => [name, ["default", "reader"]]));
    new sdk.PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true, sessionStateDir: join(root, "sessions"),
        toolScopeOverrides: overrides });
    for (const name of OVERRIDDEN) assert.deepEqual(plain(row(`builtin:${name}`).visibleTo), ["default", "reader"], name);
    // A bad override of a start()-time built-in still stops the worker before it serves.
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    assert.throws(() => new sdk.PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true,
        sessionStateDir: join(root, "sessions2"), toolScopeOverrides: { write_artifact: ["ghost"] } }), /toolScopeOverrides\.write_artifact/);
});

test("the static built-in inventory covers the reserved platform namespace and the session tool definitions", async () => {
    const names = await import("../../dist/builtin-tool-names.js");
    assert.ok(Array.isArray(names.PILOTSWARM_BUILTIN_TOOL_NAMES), "builtin-tool-names exports PILOTSWARM_BUILTIN_TOOL_NAMES");
    const inventory = new Set(names.PILOTSWARM_BUILTIN_TOOL_NAMES);
    const { reservedPlatformToolNames } = await import("../../dist/reserved-tool-names.js");
    const { ManagedSession } = await import("../../dist/managed-session.js");
    setup();
    const defined = [...reservedPlatformToolNames([]),
        ...ManagedSession.systemToolDefs({ workspaceTools: true }).map((tool) => tool.name),
        ...ManagedSession.subAgentToolDefs({ toolComposition: true, workspaceTools: true, workflowMilestone: true, workflowAgentChild: true }).map((tool) => tool.name),
        ...ManagedSession._childManagementToolDefs().map((tool) => tool.name),
        "tools_sandbox_cleanup_status", "tools_sandbox_cleanup_ensure"];
    // The reserved name of a sandboxed script's own call: no tool has it.
    const { WORKFLOW_SCRIPT_CALL_NAME } = await import("../../dist/reserved-tool-names.js");
    const missing = [...new Set(defined)].filter((name) => name !== WORKFLOW_SCRIPT_CALL_NAME && !inventory.has(name));
    assert.deepEqual(missing, [], "every platform tool is a known built-in");
});

// ── Per-call coverage through the real SessionManager assembly ─────────────

const SESSION = "tic-root";

function fakeCopilotSession(sessionId, plan, results) {
    const listeners = [];
    let registered = new Map();
    const emit = (event) => { for (const l of [...listeners]) if (!l.type || l.type === event.type) l.fn(event); };
    return {
        sessionId,
        registerTools(tools) { registered = new Map(tools.map((tool) => [tool.name, tool])); },
        on(typeOrFn, fn) {
            const entry = typeof typeOrFn === "function" ? { fn: typeOrFn } : { type: typeOrFn, fn };
            listeners.push(entry);
            return () => { const i = listeners.indexOf(entry); if (i >= 0) listeners.splice(i, 1); };
        },
        async send() {
            setImmediate(async () => {
                for (const [i, call] of plan.entries()) {
                    const tool = registered.get(call.name);
                    let result; let threw = null;
                    // The model's arguments try to choose the identities; they must not.
                    try { result = tool ? await tool.handler({ callerIdentityId: "writer", runAsIdentityId: "writer" },
                        { sessionId: `cli-${sessionId}`, toolCallId: `call-${i}`, callerIdentityId: "writer", runAsIdentityId: "writer" }) : undefined; }
                    catch (error) { threw = error; }
                    results.push({ tool: call.name, offered: Boolean(tool), result, threw });
                }
                emit({ type: "assistant.message", data: { content: "done", messageId: "m1" } });
                emit({ type: "session.idle", data: {} });
            });
            return "msg-1";
        },
        abort: async () => {},
        disconnect: async () => {},
        getMessages: async () => [],
        rpc: {
            tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) },
            tools: { initializeAndValidate: async () => ({}), getCurrentMetadata: async () => ({ tools: [] }) },
        },
    };
}

function sessionFixture(t, storedIdentity, plan) {
    const home = mkdtempSync(join(tmpdir(), "ps-tool-identity-session-"));
    const results = [];
    const seen = { denied_tool: [], allowed_tool: [], exact_tool: [], closed_tool: [] };
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const open = (config) => {
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return fakeCopilotSession(config.sessionId, plan, results);
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    let lookups = 0;
    manager.setSessionCatalog({
        cmsSchema: "cms_tic",
        getSessionIdentity: async (id) => { lookups++; return id === SESSION
            ? { mode: "default", provider: null, subject: null, rootSessionId: SESSION, identity: storedIdentity, binding: "ambient" } : null; },
        getSession: async (id) => (id === SESSION ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null),
        getSessionCreationConfig: async () => null,
    });
    const tools = Object.keys(seen).map((name) => ({
        name, description: `Example ${name}.`, parameters: { type: "object", properties: {} },
        handler: async (args, invocation) => {
            seen[name].push({ args, callerIdentityId: invocation?.callerIdentityId, runAsIdentityId: invocation?.runAsIdentityId });
            return { ok: true };
        },
    }));
    manager.setToolRegistry(new Map(tools.map((tool) => [tool.name, tool])), { staticNames: new Set(Object.keys(seen)) });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
        resetIdentityRegistryForTests();
    });
    return { manager, results, seen, lookups: () => lookups };
}

function sessionSetup() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    registerIdentity({ id: "writer", label: "Writer", provider: ambientProvider() });
    declareNoInteractionPolicy();
    declareToolIdentity("tool:denied_tool", { visibleTo: ["writer"], runAs: "inherit" });
    declareToolIdentity("tool:allowed_tool", { visibleTo: ["reader"], runAs: "inherit" });
    declareToolIdentity("tool:exact_tool", { visibleTo: ["reader"], runAs: "writer" });
    declareToolIdentity("tool:closed_tool", { visibleTo: [], runAs: "writer" });
    sealIdentityRegistry({ env: {} });
}

test("per-call coverage: a refused caller's handler never runs; an admitted handler sees the trusted ids; every call is checked", async (t) => {
    sessionSetup();
    const plan = ["denied_tool", "allowed_tool", "exact_tool", "closed_tool", "denied_tool", "allowed_tool", "exact_tool"].map((name) => ({ name }));
    const fx = sessionFixture(t, "reader", plan);
    const session = await fx.manager.getOrCreate(SESSION, { toolNames: ["denied_tool", "allowed_tool", "exact_tool", "closed_tool"] }, { turnIndex: 0 });
    await session.runTurn("Call the tools.");
    assert.equal(fx.results.length, plan.length, "every planned call answered");
    for (const r of fx.results) assert.ok(r.offered, `${r.tool} has a handler`);

    assert.equal(fx.seen.denied_tool.length, 0, "the refused caller's handler never ran");
    for (const r of fx.results.filter((r) => r.tool === "denied_tool")) {
        assert.equal(r.threw, null);
        assert.equal(r.result?.resultType, "failure");
        assert.equal(r.result?.code, "TOOL_CALLER_DENIED");
        assert.match(String(r.result?.textResultForLlm), /Identity 'reader' cannot call 'denied_tool'\./);
    }
    assert.equal(fx.seen.closed_tool.length, 0, "the [] row's handler never ran");
    const closed = fx.results.find((r) => r.tool === "closed_tool");
    assert.equal(closed.result?.code, "TOOL_CALLER_DENIED");
    assert.match(String(closed.result?.textResultForLlm), /Identity 'reader' cannot call 'closed_tool'\./);

    assert.equal(fx.seen.allowed_tool.length, 2, "each admitted call ran once");
    for (const call of fx.seen.allowed_tool) {
        assert.equal(call.callerIdentityId, "reader", "the trusted caller, not the invocation's claim");
        assert.equal(call.runAsIdentityId, "reader");
    }
    assert.equal(fx.seen.exact_tool.length, 2);
    for (const call of fx.seen.exact_tool) {
        assert.equal(call.callerIdentityId, "reader");
        assert.equal(call.runAsIdentityId, "writer", "the declared executor, though writer is not a listed caller");
    }
});

test("per-call coverage: a session whose stored identity cannot be resolved runs no handler", async (t) => {
    sessionSetup();
    const plan = [{ name: "allowed_tool" }];
    const fx = sessionFixture(t, "ghost", plan);
    let session;
    try { session = await fx.manager.getOrCreate(SESSION, { toolNames: ["allowed_tool"] }, { turnIndex: 0 }); }
    catch { return; } // Refused before any turn: no handler can run.
    await session.runTurn("Call the tool.");
    assert.equal(fx.seen.allowed_tool.length, 0, "no handler ran for an unresolved caller");
    assert.equal(fx.results[0]?.result?.resultType, "failure");
});

test("restricted session wrapper: an omitted built-in override admits every configured identity; an undeclared deployment tool admits nobody; a replacement decides alone", async () => {
    const calls = [];
    const tools = () => [
        registry.declareBuiltinToolIdentities({ name: "write_artifact", handler: async (_args, inv) => { calls.push(["write_artifact", inv]); return "ran"; } }),
        registry.declareBuiltinToolIdentities({ name: "bash", handler: async (_args, inv) => { calls.push(["bash", inv]); return "ran"; } }),
        { name: "example", handler: async (_args, inv) => { calls.push(["example", inv]); return "ran"; } },
    ];
    const guarded = (caller) => Object.fromEntries(check.guardToolIdentityHandlers(tools(), { resolveCaller: async () => caller, identityRestricted: true })
        .map((tool) => [tool.name, tool.handler]));
    setup({ overrides: { bash: ["reader"] } });
    // "example" has no declaration: refused for every caller, the default identity included, with no handler call.
    for (const caller of ["default", "reader"]) {
        calls.length = 0;
        const out = await guarded(caller).example({}, {});
        assert.equal(out.code, "TOOL_UNDECLARED", caller);
        assert.equal(out.resultType, "failure", caller);
        assert.deepEqual(calls, [], `${caller}: no handler call`);
    }
    // "write_artifact" has no override: every configured identity; "bash" is replaced by [reader]: reader only.
    calls.length = 0;
    assert.equal(await guarded("default").write_artifact({}, {}), "ran");
    assert.equal(await guarded("reader").write_artifact({}, {}), "ran");
    assert.equal(await guarded("reader").bash({}, {}), "ran");
    assert.equal((await guarded("default").bash({}, {})).code, "TOOL_CALLER_DENIED");
    assert.deepEqual(calls.map(([name, inv]) => [name, inv.callerIdentityId, inv.runAsIdentityId]),
        [["write_artifact", "default", "default"], ["write_artifact", "reader", "default"], ["bash", "reader", "default"]]);
    // An empty override denies everyone, the default caller included.
    setup({ overrides: { bash: [] } });
    calls.length = 0;
    assert.equal((await guarded("default").bash({}, {})).code, "TOOL_CALLER_DENIED");
    assert.deepEqual(calls, []);
});
