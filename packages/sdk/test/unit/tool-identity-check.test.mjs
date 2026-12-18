/**
 * WO-TOOL-DECL step 2: dispatch enforces each tool's identity declaration, caller first, then run-as.
 * - evaluateToolIdentity: the one pure decision (eligibility before execution, binding-local directed pairs,
 *   built-in replacement).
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
import { resetUserSessionSettingsForTests } from "../../dist/user-session-settings.js";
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
    validateToolIdentityDeclarations({ builtins: BUILTINS, tools: TOOLS, mcpServers: [], toolScopeOverrides: overrides });
}

const row = (binding) => toolIdentityDeclaration(binding);
const callerDenied = (caller, tool) => ({ ok: false, code: "TOOL_CALLER_DENIED", tool, callerIdentityId: caller,
    message: `Identity '${caller}' cannot call '${tool}'.` });
const pairDenied = (caller, tool, executor) => ({ ok: false, code: "TOOL_RUN_AS_DENIED", tool, callerIdentityId: caller,
    runAsIdentityId: executor, message: `Identity '${caller}' cannot run '${tool}' as '${executor}'.` });
const plain = (value) => JSON.parse(JSON.stringify(value));
const strip = (result) => {
    const out = plain(result);
    return out.ok ? { ok: true, callerIdentityId: out.callerIdentityId, runAsIdentityId: out.runAsIdentityId }
        : Object.fromEntries(Object.entries(out).filter(([key]) => ["ok", "code", "message", "tool", "callerIdentityId", "runAsIdentityId"].includes(key)));
};

test("eligibility before execution: a listed caller with inherit or exact self runs without a grant; none has a null executor", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:example", { callableFrom: ["reader"], runAs: "inherit" });
        declareToolIdentity("tool:self_exact", { callableFrom: ["reader"], runAs: "reader" });
        declareToolIdentity("tool:public_read", { callableFrom: ["default", "reader"], runAs: "none" });
    } });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "reader" });
    assert.deepEqual(strip(evaluate({ binding: row("tool:self_exact"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "reader" });
    for (const caller of ["default", "reader"]) {
        assert.deepEqual(strip(evaluate({ binding: row("tool:public_read"), callerIdentityId: caller })),
            { ok: true, callerIdentityId: caller, runAsIdentityId: null }, `${caller}: none runs credential-free`);
    }
});

test("eligibility before execution: an unlisted caller fails even with self, an explicit grant or none; [] denies everyone", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:example", { callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"]] });
        declareToolIdentity("tool:self_exact", { callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"]] });
        declareToolIdentity("tool:public_read", { callableFrom: ["reader"], runAs: "none" });
        declareToolIdentity("tool:other", { callableFrom: ["reader"], runAs: "inherit" });
        declareToolIdentity("tool:closed", { callableFrom: [], runAs: "default" });
    } });
    // writer is the executor of example (a pair exists for reader) but is not a caller: refused as a caller, no executor.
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

test("binding-local directed pairs: reader to writer runs on its own tool only; reversed, absent and other-tool grants fail", () => {
    setup({ declare: () => {
        declareToolIdentity("tool:example", { callableFrom: ["reader", "writer"], runAs: "writer", allowedPairs: [["reader", "writer"]] });
        declareToolIdentity("tool:other", { callableFrom: ["reader", "writer"], runAs: "reader" });
        declareToolIdentity("tool:no_pair", { callableFrom: ["reader"], runAs: "writer" });
    } });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "writer" });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "writer" })),
        { ok: true, callerIdentityId: "writer", runAsIdentityId: "writer" }, "a caller always runs as itself");
    // Reversed: writer to reader is not granted by reader to writer.
    assert.deepEqual(strip(evaluate({ binding: row("tool:other"), callerIdentityId: "writer" })), pairDenied("writer", "other", "reader"));
    // Absent: no pair at all; the grant on example does not carry over to no_pair.
    assert.deepEqual(strip(evaluate({ binding: row("tool:no_pair"), callerIdentityId: "reader" })), pairDenied("reader", "no_pair", "writer"));
});

test("unknown or absent caller and an unresolved binding fail closed with the lookup error", () => {
    setup({ declare: () => declareToolIdentity("tool:example", { callableFrom: ["reader"], runAs: "inherit" }) });
    for (const caller of [null, undefined, "", "ghost"]) {
        const result = evaluate({ binding: row("tool:example"), callerIdentityId: caller });
        assert.equal(result.ok, false, `${caller}: refused`);
        assert.equal(result.code, "IDENTITY_LOOKUP_UNAVAILABLE", `${caller}: ${result.code}`);
    }
    const unresolved = evaluate({ binding: null, callerIdentityId: "reader", tool: "zz_unknown" });
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.code, "IDENTITY_LOOKUP_UNAVAILABLE");
});

test("built-in replacement: omitted admits only default, [reader] admits only reader as default, both-list admits both", () => {
    setup({ overrides: { bash: ["reader"], write_artifact: ["default", "reader"] } });
    assert.deepEqual(strip(evaluate({ binding: row("builtin:wait"), callerIdentityId: "default" })),
        { ok: true, callerIdentityId: "default", runAsIdentityId: "default" });
    assert.deepEqual(strip(evaluate({ binding: row("builtin:wait"), callerIdentityId: "reader" })), callerDenied("reader", "wait"));
    assert.deepEqual(strip(evaluate({ binding: row("builtin:bash"), callerIdentityId: "reader" })),
        { ok: true, callerIdentityId: "reader", runAsIdentityId: "default" }, "the derived (reader, default) pair");
    assert.deepEqual(strip(evaluate({ binding: row("builtin:bash"), callerIdentityId: "default" })), callerDenied("default", "bash"),
        "the replacement removed default");
    for (const caller of ["default", "reader"]) {
        assert.deepEqual(strip(evaluate({ binding: row("builtin:write_artifact"), callerIdentityId: caller })),
            { ok: true, callerIdentityId: caller, runAsIdentityId: "default" });
    }
    assert.deepEqual(strip(evaluate({ binding: row("builtin:write_artifact"), callerIdentityId: "writer" })), callerDenied("writer", "write_artifact"));
    setup({ overrides: { bash: [] } });
    assert.deepEqual(strip(evaluate({ binding: row("builtin:bash"), callerIdentityId: "default" })), callerDenied("default", "bash"),
        "[] derives no pairs and admits nobody");
});

test("a deployment tool with no declaration gets no implicit reader-to-default grant", () => {
    setup();
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "default" })),
        { ok: true, callerIdentityId: "default", runAsIdentityId: "default" });
    assert.deepEqual(strip(evaluate({ binding: row("tool:example"), callerIdentityId: "reader" })), callerDenied("reader", "example"));
});

// Built-ins PilotSwarm defines only at start() (artifact tools) or per session (facts, graph, inspect) and the CLI
// built-ins a deployment overrides for its second identity.
const OVERRIDDEN = ["write_artifact", "read_artifact", "list_artifacts", "show_artifact", "draw_canvas", "update_canvas", "read_canvas",
    "show_canvas", "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "bash", "view", "create", "edit", "grep", "glob",
    "store_fact", "read_facts", "graph_search_nodes", "read_session_info", "get_infrastructure_stats"];

test("the worker knows every built-in at construction: overrides of start()-time and per-session built-ins are accepted", (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-tool-identity-check-"));
    t.after(() => { resetIdentityRegistryForTests(); resetUserSessionSettingsForTests(); fs.rmSync(root, { recursive: true, force: true }); });
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    const overrides = Object.fromEntries(OVERRIDDEN.map((name) => [name, ["default", "reader"]]));
    new sdk.PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true, sessionStateDir: join(root, "sessions"),
        toolScopeOverrides: overrides });
    for (const name of OVERRIDDEN) assert.deepEqual(plain(row(`builtin:${name}`).callableFrom), ["default", "reader"], name);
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
        ...ManagedSession._childManagementToolDefs().map((tool) => tool.name)];
    const missing = [...new Set(defined)].filter((name) => !inventory.has(name));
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
    const seen = { denied_tool: [], allowed_tool: [], pair_tool: [], no_pair_tool: [] };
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
            ? { mode: "default", provider: null, subject: null, rootSessionId: SESSION, identity: storedIdentity } : null; },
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
    declareToolIdentity("tool:denied_tool", { callableFrom: ["writer"], runAs: "inherit" });
    declareToolIdentity("tool:allowed_tool", { callableFrom: ["reader"], runAs: "inherit" });
    declareToolIdentity("tool:pair_tool", { callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"]] });
    declareToolIdentity("tool:no_pair_tool", { callableFrom: ["reader"], runAs: "writer" });
    sealIdentityRegistry({ env: {} });
}

test("per-call coverage: a refused caller's handler never runs; an admitted handler sees the trusted ids; every call is checked", async (t) => {
    sessionSetup();
    const plan = ["denied_tool", "allowed_tool", "pair_tool", "no_pair_tool", "denied_tool", "allowed_tool", "pair_tool"].map((name) => ({ name }));
    const fx = sessionFixture(t, "reader", plan);
    const session = await fx.manager.getOrCreate(SESSION, { toolNames: ["denied_tool", "allowed_tool", "pair_tool", "no_pair_tool"] }, { turnIndex: 0 });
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
    assert.equal(fx.seen.no_pair_tool.length, 0, "the refused pair's handler never ran");
    const noPair = fx.results.find((r) => r.tool === "no_pair_tool");
    assert.equal(noPair.result?.code, "TOOL_RUN_AS_DENIED");
    assert.match(String(noPair.result?.textResultForLlm), /Identity 'reader' cannot run 'no_pair_tool' as 'writer'\./);

    assert.equal(fx.seen.allowed_tool.length, 2, "each admitted call ran once");
    for (const call of fx.seen.allowed_tool) {
        assert.equal(call.callerIdentityId, "reader", "the trusted caller, not the invocation's claim");
        assert.equal(call.runAsIdentityId, "reader");
    }
    assert.equal(fx.seen.pair_tool.length, 2);
    for (const call of fx.seen.pair_tool) {
        assert.equal(call.callerIdentityId, "reader");
        assert.equal(call.runAsIdentityId, "writer", "the explicit pair's executor");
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

test("restricted session wrapper: an omitted built-in override and an undeclared deployment tool admit only the default caller; others are refused with no handler call", async () => {
    const calls = [];
    const tools = () => [
        registry.declareBuiltinToolIdentities({ name: "write_artifact", handler: async (_args, inv) => { calls.push(["write_artifact", inv]); return "ran"; } }),
        registry.declareBuiltinToolIdentities({ name: "bash", handler: async (_args, inv) => { calls.push(["bash", inv]); return "ran"; } }),
        { name: "example", handler: async (_args, inv) => { calls.push(["example", inv]); return "ran"; } },
    ];
    const guarded = (caller) => Object.fromEntries(check.guardToolIdentityHandlers(tools(), { resolveCaller: async () => caller, identityRestricted: true })
        .map((tool) => [tool.name, tool.handler]));
    // Both omissions: the built-in "write_artifact" (not identity-free) has no override and "example" has no declaration.
    setup({ overrides: { bash: ["reader"] } });
    for (const name of ["write_artifact", "example"]) {
        calls.length = 0;
        const out = await guarded("reader")[name]({}, {});
        assert.equal(out.code, "TOOL_CALLER_DENIED", name);
        assert.equal(out.resultType, "failure", name);
        assert.deepEqual(calls, [], `${name}: no handler call`);
    }
    // Controls: the default caller on both omissions; an explicit override admits its listed caller.
    calls.length = 0;
    assert.equal(await guarded("default").write_artifact({}, {}), "ran");
    assert.equal(await guarded("default").example({}, {}), "ran");
    assert.equal(await guarded("reader").bash({}, {}), "ran");
    assert.deepEqual(calls.map(([name, inv]) => [name, inv.callerIdentityId, inv.runAsIdentityId]),
        [["write_artifact", "default", "default"], ["example", "default", "default"], ["bash", "reader", "default"]]);
    // An empty override denies everyone, the default caller included.
    setup({ overrides: { bash: [] } });
    calls.length = 0;
    assert.equal((await guarded("default").bash({}, {})).code, "TOOL_CALLER_DENIED");
    assert.deepEqual(calls, []);
});
