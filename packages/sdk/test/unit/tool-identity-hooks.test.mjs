/**
 * WO-TOOL-DECL step 3: the calls PilotSwarm does not hold a handler for are checked on every call too, through the
 * session's pre-tool hooks.
 * - Copilot CLI built-ins ("builtin:<name>"): callable from the default identity unless the worker's toolScopeOverrides
 *   replaces the callers; always run as the default identity.
 * - MCP servers ("mcp:<server>"): their declaration; a server without one admits the default identity only.
 * The hook decision is pure (toolIdentityHookDecision); the session wraps it outermost around its hooks, resolves the
 * caller from the root session's stored identity (never from the call's own session id), and offers a session only the
 * MCP servers its identity may call.
 *
 * Run: node --test test/unit/tool-identity-hooks.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    declareToolIdentity, validateToolIdentityDeclarations,
} from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { SessionManager } from "../../dist/session-manager.js";

const check = await import("../../dist/tool-identity-check.js");
const exported = (name) => {
    assert.equal(typeof check[name], "function", `tool-identity-check.js exports ${name}`);
    return check[name];
};
const decide = (toolName, callerIdentityId, mcpServerNames = ["docs", "notes"]) =>
    exported("toolIdentityHookDecision")({ toolName, mcpServerNames, callerIdentityId });

/** { default, reader }; mcp:docs visible to both, run as the caller; notes undeclared; bash replaced by both, view by default only. */
function setup() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    declareToolIdentity("mcp:docs", { visibleTo: ["default", "reader"], runAs: "inherit" });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
        tools: [],
        mcpServers: ["docs", "notes"],
        toolScopeOverrides: { bash: ["default", "reader"], view: ["default"] },
    });
}

const brief = (decision) => decision === null ? null : decision.ok
    ? { ok: true, binding: decision.binding, callerIdentityId: decision.callerIdentityId, runAsIdentityId: decision.runAsIdentityId }
    : { ok: false, code: decision.code };

test("CLI built-ins: an override replaces the list and its callers run as default; without one every configured identity calls", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    assert.deepEqual(brief(decide("bash", "reader")), { ok: true, binding: "builtin:bash", callerIdentityId: "reader", runAsIdentityId: "default" });
    assert.deepEqual(brief(decide("view", "reader")), { ok: false, code: "TOOL_CALLER_DENIED" }, "the [default] replacement");
    assert.deepEqual(brief(decide("view", "default")), { ok: true, binding: "builtin:view", callerIdentityId: "default", runAsIdentityId: "default" });
    for (const name of COPILOT_CLI_BUILTIN_TOOL_NAMES.filter((n) => n !== "bash" && n !== "view")) {
        for (const caller of ["default", "reader"]) {
            assert.deepEqual(brief(decide(name, caller)), { ok: true, binding: `builtin:${name}`, callerIdentityId: caller, runAsIdentityId: "default" }, name);
        }
    }
});

test("MCP tools: a declared server admits its callers; an undeclared server admits the default identity only", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    assert.deepEqual(brief(decide("docs-search", "reader")), { ok: true, binding: "mcp:docs", callerIdentityId: "reader", runAsIdentityId: "reader" });
    assert.deepEqual(brief(decide("notes-read", "reader")), { ok: false, code: "TOOL_CALLER_DENIED" });
    assert.deepEqual(brief(decide("notes-read", "default")), { ok: true, binding: "mcp:notes", callerIdentityId: "default", runAsIdentityId: "default" });
    // A server this process never validated is an omission too: default only.
    assert.deepEqual(brief(decide("extra-read", "reader", ["extra"])), { ok: false, code: "TOOL_CALLER_DENIED" });
    assert.equal(decide("extra-read", "default", ["extra"]).ok, true);
});

test("the longest matching server name wins, whatever the order", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    for (const servers of [["a", "a-b"], ["a-b", "a"]]) {
        assert.equal(decide("a-b-c", "default", servers).binding, "mcp:a-b", servers.join(","));
        assert.equal(decide("a-c", "default", servers).binding, "mcp:a", servers.join(","));
    }
    assert.equal(decide("a", "default", ["a"]), null, "a bare server name is not a tool of it");
});

test("PilotSwarm and deployment tools are not the hook's: their handlers are guarded instead", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    for (const name of ["write_artifact", "wait", "some_deployment_tool", ""]) assert.equal(decide(name, "reader"), null, name);
});

test("no caller: CLI built-ins and MCP tools fail closed with the lookup error", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    for (const caller of [null, undefined, "", "unregistered"]) {
        assert.deepEqual(brief(decide("view", caller)), { ok: false, code: "IDENTITY_LOOKUP_UNAVAILABLE" }, String(caller));
        assert.deepEqual(brief(decide("docs-search", caller)), { ok: false, code: "IDENTITY_LOOKUP_UNAVAILABLE" }, String(caller));
    }
});

test("bindings: a CLI built-in or server row is the effective declaration; an undeclared server is a default-only omitted row (until per-method rows)", (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    const cli = exported("cliBuiltinIdentityBinding");
    const mcp = exported("mcpServerIdentityBinding");
    assert.equal(cli("write_artifact"), null, "not a CLI built-in");
    assert.deepEqual([...cli("bash").visibleTo], ["default", "reader"]);
    const view = cli("view");
    assert.equal(view.binding, "builtin:view");
    assert.equal(view.origin, "builtin");
    assert.deepEqual([...view.visibleTo], ["default"]);
    assert.deepEqual({ ...view.runAs }, { kind: "exact", id: "default" });
    assert.equal(mcp("docs").source, "declared");
    const omitted = mcp("unvalidated");
    assert.equal(omitted.binding, "mcp:unvalidated");
    assert.equal(omitted.origin, "mcp");
    assert.equal(omitted.source, "omitted");
    assert.deepEqual([...omitted.visibleTo], ["default"]);
    assert.deepEqual({ ...omitted.runAs }, { kind: "exact", id: "default" });

    // Before any validation (a standalone manager): a CLI built-in still resolves to its built-in row, visible to every
    // configured identity and run as default.
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    const unvalidated = cli("view");
    assert.equal(unvalidated.binding, "builtin:view");
    assert.equal(unvalidated.origin, "builtin");
    assert.equal(unvalidated.source, "builtin");
    assert.deepEqual([...unvalidated.visibleTo], ["default", "reader"]);
    assert.deepEqual({ ...unvalidated.runAs }, { kind: "exact", id: "default" });
    assert.deepEqual(brief(decide("view", "reader")), { ok: true, binding: "builtin:view", callerIdentityId: "reader", runAsIdentityId: "default" });
});

// ── Through the real SessionManager ─────────────────────────────────

const DOCS = { type: "http", url: "https://mcp.example.com/docs", tools: ["search"] };
const NOTES = { type: "http", url: "https://mcp.example.com/notes", tools: ["read"] };
const ROWS = { "r-root": "reader", "d-root": "default" };

function managerFixture(t) {
    setup();
    const home = mkdtempSync(join(tmpdir(), "ps-tool-identity-hooks-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, { baseMcpServers: { docs: DOCS, notes: NOTES } }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c),
        deleteSession: async () => {} });
    const lookups = [];
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => {
            lookups.push(id);
            return ROWS[id] ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: ROWS[id] } : null;
        },
        getSession: async (id) => ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running",
            status: "running", isSystem: false } : null,
    });
    const inner = { pre: [], mcp: [] };
    const hooks = {
        onPreToolUse: async (input) => { inner.pre.push(input.toolName); return undefined; },
        onPreMcpToolCall: async (input) => { inner.mcp.push(input.serverName); return undefined; },
    };
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
        resetIdentityRegistryForTests();
    });
    const open2 = async (sessionId) => {
        manager.setConfig(sessionId, { hooks });
        await manager.getOrCreate(sessionId, { toolNames: [] }, { turnIndex: 0 });
        return configs.at(-1);
    };
    return { manager, configs, inner, lookups, open: open2 };
}

const pre = (config, toolName, sessionId, root = sessionId) =>
    config.hooks.onPreToolUse({ toolName, toolArgs: {}, sessionId, timestamp: Date.now(), cwd: "/" }, { sessionId: root });
const preMcp = (config, serverName, sessionId, root = sessionId) =>
    config.hooks.onPreMcpToolCall({ serverName, toolName: "read", arguments: {}, sessionId }, { sessionId: root });
const denied = (result) => result?.permissionDecision === "deny";

test("a reader session: CLI built-ins and MCP servers it is not declared for are refused before any other hook", async (t) => {
    const fx = managerFixture(t);
    const config = await fx.open("r-root");
    assert.deepEqual(Object.keys(config.mcpServers ?? {}), ["docs"], "the undeclared server is not offered to the reader");

    const view = await pre(config, "view", "r-root");
    assert.ok(denied(view), JSON.stringify(view));
    assert.match(view.permissionDecisionReason, /^TOOL_CALLER_DENIED: /);
    assert.deepEqual(fx.inner.pre, [], "the application hook never saw the refused call");

    const bash = await pre(config, "bash", "r-root");
    assert.equal(denied(bash), false, "an overridden built-in passes");
    assert.deepEqual(fx.inner.pre, ["bash"]);

    const docs = await pre(config, "docs-search", "r-root");
    assert.equal(denied(docs), false, "a declared server's tool passes");
    const notes = await pre(config, "notes-read", "r-root");
    assert.ok(denied(notes), "a dropped server's tool, named anyway, is refused");
    assert.match(notes.permissionDecisionReason, /^TOOL_CALLER_DENIED: /);

    // A native task's call carries the child's session id; the caller is still the root session's identity.
    const child = await pre(config, "view", "r-child-task", "r-root");
    assert.ok(denied(child), JSON.stringify(child));
    assert.equal(fx.lookups.includes("r-child-task"), false, "the call's own session id is never looked up");
    assert.deepEqual(fx.inner.pre, ["bash", "docs-search"]);

    await assert.rejects(preMcp(config, "notes", "r-root"), /^Error: TOOL_CALLER_DENIED: /);
    await assert.rejects(preMcp(config, "notes", "r-child-task", "r-root"), /^Error: TOOL_CALLER_DENIED: /);
    assert.deepEqual(fx.inner.mcp, [], "the application hook never saw the refused MCP call");
    await preMcp(config, "docs", "r-root");
    assert.deepEqual(fx.inner.mcp, ["docs"]);
});

test("a default session: CLI built-ins and every server stay callable; the application hooks still run", async (t) => {
    const fx = managerFixture(t);
    const config = await fx.open("d-root");
    assert.deepEqual(Object.keys(config.mcpServers ?? {}).sort(), ["docs", "notes"]);
    for (const name of ["view", "bash", "notes-read", "docs-search", "write_artifact"]) {
        assert.equal(denied(await pre(config, name, "d-root")), false, name);
    }
    assert.deepEqual(fx.inner.pre, ["view", "bash", "notes-read", "docs-search", "write_artifact"]);
    await preMcp(config, "notes", "d-root");
    await preMcp(config, "docs", "d-root");
    assert.deepEqual(fx.inner.mcp, ["notes", "docs"]);
});

test("an unresolvable caller: CLI built-ins and MCP calls are refused with the lookup error; other tools go on", async (t) => {
    const fx = managerFixture(t);
    const config = await fx.open("r-root");
    // Lose the session's identity row after creation and forget the cached caller: the lookup now fails closed.
    ROWS["r-root"] = undefined;
    assert.ok(fx.manager.toolCallerIdentities instanceof Map, "the per-session caller cache");
    fx.manager.toolCallerIdentities.clear();
    t.after(() => { ROWS["r-root"] = "reader"; });
    const view = await pre(config, "view", "r-root");
    assert.ok(denied(view));
    assert.match(view.permissionDecisionReason, /^IDENTITY_LOOKUP_UNAVAILABLE: /);
    const docs = await pre(config, "docs-search", "r-root");
    assert.match(String(docs?.permissionDecisionReason), /^IDENTITY_LOOKUP_UNAVAILABLE: /);
    await assert.rejects(preMcp(config, "docs", "r-root"), /^Error: IDENTITY_LOOKUP_UNAVAILABLE: /);
    assert.equal(denied(await pre(config, "write_artifact", "r-root")), false, "a PilotSwarm tool is checked by its handler guard");
    assert.deepEqual(fx.inner.pre, ["write_artifact"]);
});
