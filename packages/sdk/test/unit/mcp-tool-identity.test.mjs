/**
 * IDENT-MANIFEST step 4 (bite B4): one row per MCP method, mcpServers[canonicalServerId].tools[exactWireName], with the
 * same row type as every other tool ({ runAs: "inherit" | <id>, visibleTo?: [ids] }) and the same evaluator.
 * - T4.0 declaration: both forms, all-or-nothing, the retired shapes refused (server row "mcp:<server>", callableFrom,
 *   none, allowedPairs), wildcards and unknown fields refused, [] kept, an omitted list = every configured identity.
 * - T4.1 each (server, wire name) pair is decided on its own row; the same wire name on two servers stays apart; a
 *   "<server>-<tool>" name that two servers could own is refused as ambiguous (no longest-prefix tie-break).
 * - T4.2 an undeclared method, a display alias or another server's row is refused for the default identity too
 *   (MCP_TOOL_UNDECLARED); no decision acquires a token.
 * - T4.3 a session is offered, per server, only the methods whose rows admit its caller (initial catalog); a server
 *   with none is not offered; a hidden method called anyway is refused by both hooks.
 * - STDIO: one common runAs per server across its enabled rows ([] rows validated, not counted), inherit mixed with an exact id or two exact ids refused with
 *   MCP_STDIO_RUN_AS_CONFLICT; an exact executor that is not a caller is valid on any transport (no caller==executor rule).
 * - A package server's canonical id is "pkg:<packageId>/<name>"; it never takes a deployment row.
 *
 * Run: node --test test/unit/mcp-tool-identity.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as registry from "../../dist/identity-registry.js";
import * as check from "../../dist/tool-identity-check.js";
import { SessionManager } from "../../dist/session-manager.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { publishTestMcpCatalog } from "../helpers/identity-registry.mjs";

const { registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests } = registry;

let tokenRequests = 0;
function registerBase() {
    resetIdentityRegistryForTests();
    tokenRequests = 0;
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    registerIdentity({ id: "writer", label: "Writer", provider: { id: "writer-spy", async getToken() { tokenRequests++; return "never"; } } });
    declareNoInteractionPolicy();
}
function declareThenSeal(declare) {
    registerBase();
    declare();
    return sealIdentityRegistry({ env: {} });
}
function failure(fn) {
    try { fn(); } catch (error) { return error; }
    assert.fail("expected a refusal");
}
function assertRefused(fn, code, ...parts) {
    const error = failure(fn);
    assert.equal(error.code, code, error.message);
    for (const part of parts) assert.ok(error.message.includes(part), `${error.message} should name ${part}`);
    return error;
}
const view = (server, tool) => {
    const row = registry.mcpToolIdentityDeclaration(server, tool);
    return row && { visibleTo: [...row.visibleTo], runAs: { ...row.runAs } };
};
const decide = (server, tool, caller) => check.mcpToolIdentityDecision({ server, tool, callerIdentityId: caller });
const ok = (d) => (d.ok ? [d.callerIdentityId, d.runAsIdentityId] : d.code);

// ── T4.0 declaration ──

test("T4.0: the deployment form declares each pair; the per-server form is the same; an absent pair has no row", () => {
    declareThenSeal(() => {
        registry.declareMcpToolIdentities({ docs: { tools: {
            browse: { visibleTo: ["default", "reader"], runAs: "inherit" },
            save: { visibleTo: ["reader"], runAs: "writer" },
            all: { runAs: "inherit" },
            closed: { visibleTo: [], runAs: "inherit" },
        } } });
        registry.declareMcpToolIdentities("wiki", { tools: { browse: { visibleTo: ["writer"], runAs: "inherit" } } });
        // An identical repeat is accepted.
        registry.declareMcpToolIdentities("wiki", { tools: { browse: { visibleTo: ["writer"], runAs: "inherit" } } });
    });
    assert.deepEqual(view("docs", "browse"), { visibleTo: ["default", "reader"], runAs: { kind: "inherit" } });
    assert.deepEqual(view("docs", "save"), { visibleTo: ["reader"], runAs: { kind: "exact", id: "writer" } });
    assert.deepEqual(view("docs", "all").visibleTo.sort(), ["default", "reader", "writer"], "omitted: every configured identity");
    assert.deepEqual(view("docs", "closed").visibleTo, [], "[] stays []");
    assert.equal(view("docs", "delete"), null);
    assert.equal(view("ghost", "browse"), null);
    assert.deepEqual([...registry.mcpDeclaredToolNames("docs")], ["all", "browse", "closed", "save"]);
});

test("T4.0: a server declared again with other rows is refused (no merge); nothing of a refused call is installed", () => {
    registerBase();
    registry.declareMcpToolIdentities("docs", { tools: { browse: { visibleTo: ["default"], runAs: "inherit" } } });
    assertRefused(() => registry.declareMcpToolIdentities("docs", { tools: { browse: { visibleTo: ["reader"], runAs: "inherit" } } }),
        "IDENTITY_REGISTRY_INVALID", "docs");
    assertRefused(() => registry.declareMcpToolIdentities({
        fresh: { tools: { ok: { visibleTo: ["default"], runAs: "inherit" } } },
        bad: { tools: { "*": { visibleTo: ["default"], runAs: "inherit" } } },
    }), "IDENTITY_REGISTRY_INVALID", "wildcard");
    sealIdentityRegistry({ env: {} });
    assert.equal(view("fresh", "ok"), null, "all or nothing");
});

test("T4.0: the retired shapes, malformed rows and unknown ids are refused", () => {
    for (const [manifest, part] of [
        [{ docs: { browse: { visibleTo: ["default"], runAs: "inherit" } } }, "tools"],
        [{ docs: { tools: { browse: { visibleTo: ["default"], runAs: "inherit" } }, runAs: "inherit" } }, "unknown field runAs"],
        [{ docs: { tools: { "*": { visibleTo: ["default"], runAs: "inherit" } } } }, "wildcard"],
        [{ docs: { tools: { "a b": { visibleTo: ["default"], runAs: "inherit" } } } }, "tool name"],
        [{ docs: { tools: { browse: { callableFrom: ["default"], runAs: "inherit" } } } }, "callableFrom was renamed visibleTo"],
        [{ docs: { tools: { browse: { visibleTo: ["default"], runAs: "none" } } } }, "none"],
        [{ docs: { tools: { browse: { visibleTo: ["default"], runAs: "exact:default" } } } }, "exact:"],
        [{ docs: { tools: { browse: { visibleTo: ["default"], runAs: "inherit", allowedPairs: [] } } } }, "allowedPairs"],
        [{ docs: { tools: { browse: { visibleTo: null, runAs: "inherit" } } } }, "visibleTo"],
        [{ docs: { tools: { browse: { visibleTo: ["default", "default"], runAs: "inherit" } } } }, "twice"],
        [{ "bad server!": { tools: { browse: { runAs: "inherit" } } } }, "server id"],
    ]) {
        registerBase();
        assertRefused(() => registry.declareMcpToolIdentities(manifest), "IDENTITY_REGISTRY_INVALID", part);
    }
    registerBase();
    sealIdentityRegistry({ env: {} });
    assertRefused(() => registry.declareMcpToolIdentities({ docs: { tools: { browse: { visibleTo: ["ghost"], runAs: "inherit" } } } }),
        "IDENTITY_REGISTRY_INVALID", "ghost");
    // The retired server-level row: declareToolIdentity("mcp:<server>") points to the per-method form.
    registerBase();
    assertRefused(() => registry.declareToolIdentity("mcp:docs", { visibleTo: ["default"], runAs: "inherit" }),
        "IDENTITY_REGISTRY_INVALID", "declareMcpToolIdentities");
});

test("T4.0: a package server's canonical id never takes a deployment row, and its own rows never reach the deployment server", () => {
    declareThenSeal(() => registry.declareMcpToolIdentities({
        notes: { tools: { read: { visibleTo: ["default"], runAs: "default" } } },
        "pkg:acme/notes": { tools: { write: { visibleTo: ["reader"], runAs: "inherit" } } },
    }));
    assert.equal(registry.mcpCanonicalServerId("notes", null), "notes");
    assert.equal(registry.mcpCanonicalServerId("notes", "acme"), "pkg:acme/notes");
    assert.equal(view("pkg:acme/notes", "read"), null);
    assert.equal(view("notes", "write"), null);
    // A package that is not installed is not a validation failure; a deployment server that is missing is.
    registry.validateMcpToolIdentities({ notes: { transport: "stdio" } });
    assertRefused(() => registry.validateMcpToolIdentities({}), "IDENTITY_REGISTRY_INVALID", "notes");
});

// ── T4.1 / T4.2 decisions ──

test("T4.1: each pair is decided on its own row with the one evaluator; an exact executor need not be a caller", () => {
    declareThenSeal(() => registry.declareMcpToolIdentities({
        docs: { tools: {
            browse: { visibleTo: ["default", "reader"], runAs: "inherit" },
            save: { visibleTo: ["reader"], runAs: "writer" },
            closed: { visibleTo: [], runAs: "inherit" },
        } },
        wiki: { tools: { browse: { visibleTo: ["writer"], runAs: "default" } } },
    }));
    assert.deepEqual(ok(decide("docs", "browse", "reader")), ["reader", "reader"]);
    assert.deepEqual(ok(decide("docs", "browse", "default")), ["default", "default"]);
    assert.equal(ok(decide("docs", "browse", "writer")), "TOOL_CALLER_DENIED");
    assert.equal(ok(decide("wiki", "browse", "reader")), "TOOL_CALLER_DENIED", "the same wire name on another server is another row");
    assert.deepEqual(ok(decide("wiki", "browse", "writer")), ["writer", "default"]);
    assert.deepEqual(ok(decide("docs", "save", "reader")), ["reader", "writer"], "a listed caller runs as the declared executor");
    assert.equal(ok(decide("docs", "save", "writer")), "TOOL_CALLER_DENIED", "the executor is not a caller");
    assert.equal(ok(decide("docs", "closed", "default")), "TOOL_CALLER_DENIED", "[] admits nobody, default included");
    assert.equal(ok(decide("docs", "browse", "ghost")), "IDENTITY_LOOKUP_UNAVAILABLE");
    assert.equal(ok(decide("docs", "browse", null)), "IDENTITY_LOOKUP_UNAVAILABLE");
    assert.equal(tokenRequests, 0, "a decision never acquires a token");
});

test("T4.2: an undeclared method, another server's row or an unknown server is MCP_TOOL_UNDECLARED, for the default identity too", () => {
    declareThenSeal(() => registry.declareMcpToolIdentities({
        docs: { tools: { browse: { visibleTo: ["default"], runAs: "inherit" } } },
        wiki: { tools: { save: { visibleTo: ["default"], runAs: "inherit" } } },
    }));
    for (const [server, tool] of [["docs", "delete"], ["docs", "save"], ["ghost", "browse"], ["docs", "Browse"]]) {
        const d = decide(server, tool, "default");
        assert.equal(d.code, "MCP_TOOL_UNDECLARED", `${server}/${tool}`);
        assert.ok(d.message.includes(`server ${server}`) && d.message.includes(`tool ${tool}`), d.message);
    }
    assert.equal(tokenRequests, 0);
});

test("T4.1/T4.2 at the hooks: '<server>-<tool>' names resolve by exact match, no prefix tie-break; aliases and ambiguous names are refused", () => {
    declareThenSeal(() => registry.declareMcpToolIdentities({
        ado: { tools: { "rest-get": { visibleTo: ["default"], runAs: "inherit" }, query: { visibleTo: ["default"], runAs: "inherit" } } },
        "ado-rest": { tools: { get: { visibleTo: ["reader"], runAs: "inherit" } } },
        docs: { tools: { browse: { visibleTo: ["default"], runAs: "inherit" } } },
    }));
    const servers = new Map([["ado", "ado"], ["ado-rest", "ado-rest"], ["docs", "docs"], ["alias", "docs"]]);
    const hook = (toolName, caller) => {
        const d = check.toolIdentityHookDecision({ toolName, mcpServers: servers, callerIdentityId: caller });
        return d && (d.ok ? [d.callerIdentityId, d.runAsIdentityId] : d.code);
    };
    assert.deepEqual(hook("ado-query", "default"), ["default", "default"]);
    assert.deepEqual(hook("docs-browse", "default"), ["default", "default"]);
    // "ado-rest-get" is ado/rest-get or ado-rest/get: both are declared, so it is ambiguous, for every caller.
    assert.equal(hook("ado-rest-get", "default"), "MCP_TOOL_UNDECLARED");
    assert.equal(hook("ado-rest-get", "reader"), "MCP_TOOL_UNDECLARED");
    assert.equal(hook("docs-delete", "default"), "MCP_TOOL_UNDECLARED");
    // A name that no session server prefixes is not the hook's (its handler guard decides it).
    assert.equal(hook("store_fact", "default"), null);
    // The pre-MCP hook: the reported server must be the session's; its pair is decided on the current row.
    const pre = (serverName, toolName, caller) => {
        const d = check.mcpPreCallDecision({ serverName, toolName, mcpServers: servers, callerIdentityId: caller });
        return d.ok ? [d.callerIdentityId, d.runAsIdentityId] : d.code;
    };
    assert.deepEqual(pre("docs", "browse", "default"), ["default", "default"]);
    assert.equal(pre("docs", "browse", "reader"), "TOOL_CALLER_DENIED");
    assert.equal(pre("nope", "browse", "default"), "MCP_TOOL_UNDECLARED", "not a server of this session");
    assert.equal(pre("ado-rest", "get", "default"), "TOOL_CALLER_DENIED");
    assert.equal(tokenRequests, 0);
});

// ── STDIO common runAs ──

test("STDIO: one common runAs per server across its enabled rows; inherit plus exact, or two exact ids, is MCP_STDIO_RUN_AS_CONFLICT", () => {
    declareThenSeal(() => registry.declareMcpToolIdentities({
        uniform: { tools: { a: { visibleTo: ["default"], runAs: "inherit" }, b: { visibleTo: ["reader", "writer"], runAs: "inherit" },
            c: { visibleTo: [], runAs: "inherit" } } },
        pinned: { tools: { a: { visibleTo: ["reader"], runAs: "writer" }, b: { visibleTo: ["default"], runAs: "writer" } } },
        mixed: { tools: { a: { visibleTo: ["default"], runAs: "inherit" }, b: { visibleTo: ["reader"], runAs: "default" } } },
        // A disabled ([]) row is validated but not exposed: its runAs does not count until it is enabled.
        parked: { tools: { a: { visibleTo: ["default"], runAs: "inherit" }, b: { visibleTo: [], runAs: "default" } } },
        twoExact: { tools: { a: { visibleTo: ["default"], runAs: "default" }, b: { visibleTo: ["reader"], runAs: "writer" } } },
    }));
    registry.validateMcpToolIdentities({ uniform: { transport: "stdio" }, pinned: { transport: "stdio" },
        mixed: { transport: "http" }, twoExact: { transport: "http" }, parked: { transport: "stdio" } });
    for (const server of ["mixed", "twoExact"]) {
        assertRefused(() => registry.validateMcpToolIdentities({ uniform: { transport: "stdio" }, pinned: { transport: "stdio" }, parked: { transport: "stdio" },
            mixed: { transport: server === "mixed" ? "stdio" : "http" }, twoExact: { transport: server === "twoExact" ? "stdio" : "http" } }),
        "MCP_STDIO_RUN_AS_CONFLICT", server);
    }
    // The same rule as a pure check, for an attach or a reload before anything starts.
    assertRefused(() => registry.checkMcpStdioRunAs("x", { a: { runAs: "inherit" }, b: { visibleTo: ["reader"], runAs: "writer" } }), "MCP_STDIO_RUN_AS_CONFLICT", "a=inherit", "b=writer");
    registry.checkMcpStdioRunAs("x", { a: { runAs: "inherit" }, b: { visibleTo: [], runAs: "writer" } });
    registry.checkMcpStdioRunAs("x", { a: { runAs: "writer", visibleTo: ["reader"] }, b: { runAs: "writer" } });
});

// ── T4.3 offers ──

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const DOCS = { type: "local", command: "node", args: ["docs.mjs"], tools: ["*"] };
const NOTES = { type: "http", url: "https://notes.example.test/mcp", tools: ["read", "write", "extra"] };
const OWNER = { provider: "test", subject: "alice" };
const IDS = { "d-root": "default", "r-root": "reader" };

function managerFixture(t) {
    registerBase();
    registry.declareMcpToolIdentities({
        docs: { tools: { browse: { visibleTo: ["default", "reader"], runAs: "inherit" }, admin: { visibleTo: ["default"], runAs: "inherit" } } },
        notes: { tools: { read: { visibleTo: ["default"], runAs: "inherit" }, write: { visibleTo: [], runAs: "inherit" },
            hidden: { visibleTo: ["default", "reader"], runAs: "inherit" } } },
    });
    sealIdentityRegistry({ env: {} });
    registry.validateToolIdentityDeclarations({ builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
        tools: [], toolScopeOverrides: {} });
    registry.validateMcpToolIdentities({ docs: { transport: "stdio" }, notes: { transport: "http" } });
    const home = tmp("ps-mcp-tool-identity-");
    const configs = [];
    publishTestMcpCatalog({ docs: DOCS, notes: NOTES });
    // Each server's members (its identityContexts, exact ids): both registered identities, so only the per-method rows decide.
    const manager = new SessionManager(undefined, null, { baseMcpServers: { docs: DOCS, notes: NOTES },
        mcpIdentityContexts: new Map([["docs", new Set(["default", "reader"])], ["notes", new Set(["default", "reader"])]]) }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c), deleteSession: async () => {} });
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => (IDS[id] ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: IDS[id], binding: "ambient" } : null),
        getSession: async (id) => (IDS[id] ? { sessionId: id, owner: OWNER, state: "running", status: "running", isSystem: false } : null),
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

test("T4.3: each server is offered only the methods whose rows admit the caller, within its configured tools; a server with none is not offered", async (t) => {
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("d-root", { toolNames: [] }, { turnIndex: 0 });
    const def = configs.at(-1);
    assert.deepEqual([...(def.mcpServers.docs?.tools ?? [])].sort(), ["admin", "browse"]);
    // notes lists read, write and extra: write is [] and extra has no row; hidden has a row but is not configured.
    assert.deepEqual([...(def.mcpServers.notes?.tools ?? [])].sort(), ["read"]);
    await manager.getOrCreate("r-root", { toolNames: [] }, { turnIndex: 0 });
    const reader = configs.at(-1);
    assert.deepEqual([...(reader.mcpServers?.docs?.tools ?? [])], ["browse"]);
    assert.equal(reader.mcpServers?.notes, undefined, "no method of notes admits reader");
});

test("T4.3: a hidden or undeclared method named anyway is refused by both hooks before anything runs", async (t) => {
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("r-root", { toolNames: [] }, { turnIndex: 0 });
    const hooks = configs.at(-1).hooks;
    for (const [toolName, code] of [["docs-admin", "TOOL_CALLER_DENIED"], ["docs-delete", "MCP_TOOL_UNDECLARED"], ["notes-read", "TOOL_CALLER_DENIED"]]) {
        const pre = await hooks.onPreToolUse({ toolName, toolArgs: {} }, { sessionId: "r-root" });
        assert.equal(pre?.permissionDecision, "deny", toolName);
        assert.match(pre.permissionDecisionReason, new RegExp(`^${code}: `), toolName);
    }
    for (const [serverName, toolName, code] of [["docs", "admin", "TOOL_CALLER_DENIED"], ["docs", "delete", "MCP_TOOL_UNDECLARED"]]) {
        await assert.rejects(hooks.onPreMcpToolCall({ serverName, toolName }, { sessionId: "r-root" }), { message: new RegExp(`^${code}: `) });
    }
    const allowed = await hooks.onPreToolUse({ toolName: "docs-browse", toolArgs: {} }, { sessionId: "r-root" });
    assert.notEqual(allowed?.permissionDecision, "deny");
    assert.equal(tokenRequests, 0);
});
