/**
 * IDENT-MANIFEST step 1 (was WO-TOOL-DECL step 1): typed, binding-keyed tool identity declarations
 * { runAs, visibleTo? } and the built-in visibleTo overrides (toolScopeOverrides). Startup validation only: nothing here
 * dispatches a tool or acquires a token.
 *
 * Run: node --test test/unit/tool-identity-declarations.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as registry from "../../dist/identity-registry.js";
import * as sdk from "../../dist/index.js";
import { resetUserSessionSettingsForTests } from "../../dist/user-session-settings.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

const { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry,
    resetIdentityRegistryForTests } = registry;

const INVALID = "IDENTITY_REGISTRY_INVALID";
const BUILTINS = ["wait", "ask_user", "bash", "view"];
const TOOLS = ["example_tool", "other_tool"];
/** The loaded MCP catalog the per-method rows are validated against (validateMcpToolIdentities). */
const MCP_CATALOG = { "example-server": { transport: "http" }, "other-server": { transport: "http" } };

/** Token requests seen by the spy provider: validation must never acquire one. */
let tokenRequests = 0;

/** default + reader + writer (a custom provider that counts token requests) + an owner-bound id, plus `extra` ids. */
function registerBase({ extra = [] } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    registerIdentity({ id: "writer", label: "Writer", provider: { id: "writer-spy", async getToken() { tokenRequests++; return "never"; } } });
    registerIdentity({ id: "owner", label: "Owner", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    for (const id of extra) registerIdentity({ id, label: `Id ${id}`, provider: ambientProvider() });
    declareNoInteractionPolicy();
}

function sealBase(opts) {
    registerBase(opts);
    return sealIdentityRegistry({ env: {} });
}

/** Declarations made by startup code before the seal (after it, an unregistered id fails at once). */
function declareThenSeal(declare, opts) {
    registerBase(opts);
    declare();
    return sealIdentityRegistry({ env: {} });
}

/** Mark the inventory's built-ins as declared by PilotSwarm code. */
function declareBuiltins(names = BUILTINS) {
    for (const name of names) registry.builtinToolIdentity(name);
}

function inventory(extra = {}) {
    return { builtins: BUILTINS, tools: TOOLS, ...extra };
}

function failure(fn) {
    try { fn(); } catch (error) { return { code: error.code, message: String(error.message) }; }
    return null;
}

/** The call fails startup with IDENTITY_REGISTRY_INVALID and a message naming every `parts` entry. */
function assertInvalid(fn, ...parts) {
    const error = failure(fn);
    assert.ok(error, `expected a startup failure naming ${parts.join(", ")}`);
    assert.equal(error.code, INVALID, error.message);
    for (const part of parts) assert.ok(error.message.includes(part), `"${error.message}" names ${part}`);
    return error;
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const view = (binding) => {
    const d = registry.toolIdentityDeclaration(binding);
    return d && plain({ visibleTo: d.visibleTo, runAs: d.runAs });
};
/** One MCP (server, method) row, as its effective declaration reads. */
const mcpView = (server, tool) => {
    const d = registry.mcpToolIdentityDeclaration(server, tool);
    return d && plain({ binding: d.binding, visibleTo: d.visibleTo, runAs: d.runAs });
};
const DEFAULT_EXACT = { kind: "exact", id: "default" };
/** registerBase's identities, in registration order: an omitted built-in list is all of them. */
const ALL_IDS = ["default", "reader", "writer", "owner"];

test.after(() => {
    resetIdentityRegistryForTests();
    resetUserSessionSettingsForTests();
    useRunAsMeRegistry(false);
    assert.equal(tokenRequests, 0, "no validation acquired a token");
});

// ── Declaration validation ─────────────────────────────────────────

test("the old identityScope API is gone and the typed declaration API is exported", () => {
    for (const old of ["declareToolIdentityScopes", "toolIdentityScope", "declaredToolIdentityScopes", "AMBIENT_DIRECT_TOOLS"]) {
        assert.equal(registry[old], undefined, `${old} is removed from identity-registry`);
        assert.equal(sdk[old], undefined, `${old} is not exported from the package`);
    }
    for (const name of ["declareToolIdentity", "toolIdentityDeclaration", "declaredToolIdentities", "validateToolIdentityDeclarations",
        "declareMcpToolIdentities", "mcpToolIdentityDeclaration", "declaredMcpToolIdentities", "validateMcpToolIdentities"]) {
        assert.equal(typeof registry[name], "function", `identity-registry exports ${name}`);
        assert.equal(sdk[name], registry[name], `the package exports ${name}`);
    }
    assert.equal(typeof registry.builtinToolIdentity, "function", "the shared fixed-default built-in helper exists");
    assert.deepEqual([...sdk.COPILOT_CLI_BUILTIN_TOOL_NAMES].sort(), ["apply_patch", "bash", "create", "edit", "glob", "grep", "list_agents",
        "list_bash", "read_agent", "read_bash", "rg", "skill", "sql", "stop_bash", "task", "view", "web_fetch", "write_agent", "write_bash"]);
});

test("default-only startup passes: built-ins run as default for default; a binding without a declaration has no row", () => {
    resetIdentityRegistryForTests();
    sealIdentityRegistry({ env: {} });
    declareBuiltins();
    registry.validateToolIdentityDeclarations(inventory());
    assert.deepEqual(view("builtin:wait"), { visibleTo: ["default"], runAs: DEFAULT_EXACT });
    // A missing declaration is not an omitted visibleTo list: it grants nothing here.
    assert.equal(registry.toolIdentityDeclaration("tool:example_tool"), null);
    assert.equal(registry.mcpToolIdentityDeclaration("example-server", "list_items"), null, "an MCP method without a row has none");
    assertInvalid(() => registry.toolIdentityDeclaration("mcp:example-server"), "mcp:example-server", "declareMcpToolIdentities");
    registry.validateMcpToolIdentities(MCP_CATALOG);
    assert.equal(registry.declaredMcpToolIdentities().size, 0);
    assert.equal(registry.toolIdentityDeclaration("tool:not_in_inventory"), null);
    assert.equal(registry.toolIdentityDeclaration("builtin:not_a_builtin"), null);
    const listed = registry.declaredToolIdentities();
    for (const binding of ["builtin:wait", "builtin:bash"]) assert.ok(listed.has(binding), binding);
    for (const binding of ["tool:example_tool", "mcp:example-server", "mcp:example-server/list_items"]) assert.equal(listed.has(binding), false, binding);
});

test("inherit and exact normalize to a tagged executor; ids stay raw; an omitted visibleTo is every configured identity", () => {
    sealBase();
    declareBuiltins();
    registry.declareToolIdentity("tool:example_tool", { visibleTo: ["default", "reader"], runAs: "inherit" });
    registry.declareToolIdentity("tool:other_tool", { visibleTo: ["reader", "owner"], runAs: "inherit" });
    registry.declareMcpToolIdentities({
        "example-server": { tools: { list_items: { visibleTo: ["reader"], runAs: "writer" } } },
        "other-server": { tools: { read: { runAs: "inherit" } } },
    });
    registry.validateToolIdentityDeclarations(inventory());
    registry.validateMcpToolIdentities(MCP_CATALOG);
    assert.deepEqual(view("tool:example_tool"), { visibleTo: ["default", "reader"], runAs: { kind: "inherit" } });
    assert.deepEqual(view("tool:other_tool"), { visibleTo: ["reader", "owner"], runAs: { kind: "inherit" } });
    assert.deepEqual(mcpView("example-server", "list_items"),
        { binding: "mcp:example-server/list_items", visibleTo: ["reader"], runAs: { kind: "exact", id: "writer" } });
    assert.deepEqual(mcpView("other-server", "read").visibleTo.sort(), ["default", "owner", "reader", "writer"], "omitted: every configured identity");
    assert.equal(registry.mcpToolIdentityDeclaration("other-server", "write"), null, "another method of the server has no row");
    const stored = registry.mcpToolIdentityDeclaration("example-server", "list_items");
    assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.visibleTo), "lookups are frozen");
    // An identical MCP server declaration again is idempotent; other rows for the same server are a conflict (no merge).
    registry.declareMcpToolIdentities("example-server", { tools: { list_items: { visibleTo: ["reader"], runAs: "writer" } } });
    assertInvalid(() => registry.declareMcpToolIdentities("example-server", { tools: { list_items: { visibleTo: ["reader"], runAs: "inherit" } } }), "example-server");
    assertInvalid(() => registry.declareMcpToolIdentities("example-server", { tools: { list_items: { visibleTo: ["reader"], runAs: "writer" }, other: { runAs: "inherit" } } }), "example-server");
    // Declaring the same row again is idempotent; a different row for the same binding is a conflict.
    registry.declareToolIdentity("tool:example_tool", { visibleTo: ["default", "reader"], runAs: "inherit" });
    assertInvalid(() => registry.declareToolIdentity("tool:example_tool", { visibleTo: ["default"], runAs: "inherit" }), "tool:example_tool");
    // The same name as an MCP method is another binding.
    registry.declareMcpToolIdentities({ example_tool: { tools: { example_tool: { visibleTo: ["writer"], runAs: "inherit" } } } });
    assert.deepEqual(view("tool:example_tool").visibleTo, ["default", "reader"]);
    assert.deepEqual(mcpView("example_tool", "example_tool").visibleTo, ["writer"]);
});

test("runAs is inherit or a registered id: the retired none and exact: forms are refused, and none and inherit are reserved ids", () => {
    sealBase();
    for (const runAs of ["none", "exact:none", "exact:inherit", "exact:writer", "exact:", "None", "Exact:none", "", "  "]) {
        assertInvalid(() => registry.declareToolIdentity("tool:bad_escape", { visibleTo: ["default"], runAs }), "tool:bad_escape");
    }
    for (const id of ["none", "inherit"]) {
        resetIdentityRegistryForTests();
        assertInvalid(() => registerIdentity({ id, label: id, provider: ambientProvider() }), "reserved");
    }
});

test("[] is a legal deny-all row: it stays [] (never omission) and its identities are still checked", () => {
    sealBase();
    registry.declareToolIdentity("tool:example_tool", { visibleTo: [], runAs: "writer" });
    registry.declareMcpToolIdentities({ "example-server": { tools: { list_items: { visibleTo: [], runAs: "inherit" } } } });
    registry.validateToolIdentityDeclarations(inventory({ builtins: [] }));
    registry.validateMcpToolIdentities(MCP_CATALOG);
    assert.deepEqual(view("tool:example_tool").visibleTo, []);
    assert.deepEqual(mcpView("example-server", "list_items"), { binding: "mcp:example-server/list_items", visibleTo: [], runAs: { kind: "inherit" } });
    assert.deepEqual(plain(registry.declaredToolIdentities().get("tool:example_tool").visibleTo), []);
    assert.equal(registry.toolIdentityDeclaration("tool:example_tool").source, "declared");
    // A disabled row naming an unknown identity still fails startup.
    declareThenSeal(() => registry.declareToolIdentity("tool:example_tool", { visibleTo: [], runAs: "ghost" }));
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ builtins: [] })), "tool:example_tool", "ghost");
    declareThenSeal(() => registry.declareMcpToolIdentities({ "example-server": { tools: { list_items: { visibleTo: [], runAs: "ghost" } } } }));
    assertInvalid(() => registry.validateMcpToolIdentities(MCP_CATALOG), "example-server", "list_items", "ghost");
});

test("an unknown visibleTo id or exact target fails startup naming the binding and the id", () => {
    const cases = [
        ["unknown visible id", { visibleTo: ["default", "ghost"], runAs: "inherit" }],
        ["unknown exact target", { visibleTo: ["reader"], runAs: "ghost" }],
        ["unknown exact target, omitted list", { runAs: "ghost" }],
    ];
    for (const [label, declaration] of cases) {
        declareThenSeal(() => registry.declareToolIdentity("tool:example_tool", declaration));
        assert.ok(assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ builtins: [] })), "tool:example_tool", "ghost"), label);
        declareThenSeal(() => registry.declareMcpToolIdentities({ "example-server": { tools: { list_items: declaration } } }));
        assert.ok(assertInvalid(() => registry.validateMcpToolIdentities(MCP_CATALOG), "example-server", "list_items", "ghost"), label);
    }
    // Declared after the seal, an unknown identity fails at once as well.
    sealBase();
    assertInvalid(() => registry.declareToolIdentity("tool:example_tool", { visibleTo: ["ghost"], runAs: "inherit" }), "tool:example_tool", "ghost");
    assertInvalid(() => registry.declareMcpToolIdentities({ "example-server": { tools: { list_items: { visibleTo: ["ghost"], runAs: "inherit" } } } }), "example-server", "ghost");
    assert.equal(registry.mcpToolIdentityDeclaration("example-server", "list_items"), null, "nothing was installed");
});

test("malformed, partial, duplicate and old-shape rows fail with the binding and the reason", () => {
    sealBase();
    const bad = [
        [{ visibleTo: ["default", "default"], runAs: "inherit" }, "duplicate"],
        [{ visibleTo: ["default"] }, "runAs"],
        [{ visibleTo: "default", runAs: "inherit" }, "visibleTo"],
        [{ visibleTo: null, runAs: "inherit" }, "visibleTo"],
        [{ visibleTo: ["Default"], runAs: "inherit" }, "visibleTo"],
        [{ visibleTo: ["*"], runAs: "inherit" }, "visibleTo"],
        [{ callableFrom: ["reader"], runAs: "inherit" }, "callableFrom was renamed visibleTo"],
        [{ callableFrom: ["reader"], visibleTo: ["reader"], runAs: "inherit" }, "callableFrom was renamed visibleTo"],
        [{ visibleTo: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"]] }, "allowedPairs"],
        [{ visibleTo: ["reader"], runAs: "inherit", extra: true }, "extra"],
        [{ visibleTo: ["reader"], runAs: "inherit", identityScope: "inherit" }, "identityScope"],
        ["none", "visibleTo"],
        ["inherit", "visibleTo"],
        [["reader"], "visibleTo"],
        [null, "visibleTo"],
        [undefined, "visibleTo"],
    ];
    for (const [declaration, reason] of bad) {
        assertInvalid(() => registry.declareToolIdentity("tool:example_tool", declaration), "tool:example_tool", reason);
    }
    assert.equal(registry.toolIdentityDeclaration("tool:example_tool"), null, "no failed declaration was stored");
    // Bindings: origin-qualified canonical keys only; an MCP server has no row of its own, in any key form.
    for (const binding of ["example_tool", "plugin:example_tool", "tool:", "tool:a b", "mcp:example-server/list_items", "mcp:example-server/"]) {
        assertInvalid(() => registry.declareToolIdentity(binding, { visibleTo: ["default"], runAs: "inherit" }), binding);
    }
    for (const binding of ["mcp:example-server", "mcp:example-server/list_items"]) {
        assertInvalid(() => registry.declareToolIdentity(binding, { visibleTo: ["default"], runAs: "inherit" }), binding, "declareMcpToolIdentities");
        assertInvalid(() => registry.toolIdentityDeclaration(binding), binding, "declareMcpToolIdentities");
    }
    // MCP rows: per exact method; a server-level row, a wildcard or a malformed method row is refused and installs nothing.
    const badMcp = [
        [{ visibleTo: ["default"], runAs: "inherit" }, "unknown field"],
        [{ tools: { list_items: { visibleTo: ["default"], runAs: "inherit" } }, runAs: "inherit" }, "unknown field"],
        [{ tools: ["list_items"] }, "tools"],
        [{ tools: { "*": { runAs: "inherit" } } }, "wildcard"],
        [{ tools: { list_items: { visibleTo: ["default"] } } }, "runAs"],
        [{ tools: { list_items: { visibleTo: ["default", "default"], runAs: "inherit" } } }, "duplicate"],
    ];
    for (const [entry, reason] of badMcp) {
        assertInvalid(() => registry.declareMcpToolIdentities({ "example-server": entry }), "example-server", reason);
    }
    assert.equal(registry.declaredMcpToolIdentities().size, 0, "no failed MCP declaration was stored");
    // The retired inventory field is ignored.
    registry.validateToolIdentityDeclarations(inventory({ mcpServers: ["example-server/list_items"] }));
    // Duplicate inventory entries and built-in rows declared as deployment rows.
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ tools: ["example_tool", "example_tool"] })), "example_tool", "duplicate");
    assertInvalid(() => registry.declareToolIdentity("builtin:wait", { visibleTo: ["default"], runAs: "default" }), "builtin:wait");
});

test("a declared binding missing from the inventory is not bound: it grants nothing, and startup goes on", () => {
    sealBase();
    registry.declareToolIdentity("tool:gone_tool", { visibleTo: ["default"], runAs: "inherit" });
    // Ruling on rows that bind later: an absent named tool stays a warning (the worker logs it) and grants nothing.
    registry.validateToolIdentityDeclarations(inventory());
    assert.equal(registry.toolIdentityDeclaration("tool:gone_tool"), null);
    registry.validateToolIdentityDeclarations(inventory({ tools: ["gone_tool"] }));
    assert.deepEqual([...registry.toolIdentityDeclaration("tool:gone_tool").visibleTo], ["default"], "bound once the inventory lists it");
    // An MCP server missing from the loaded catalog fails MCP validation (the tool inventory does not see MCP rows).
    sealBase();
    registry.declareMcpToolIdentities({ "gone-server": { tools: { list_items: { visibleTo: [], runAs: "inherit" } } } });
    registry.validateToolIdentityDeclarations(inventory());
    assertInvalid(() => registry.validateMcpToolIdentities(MCP_CATALOG), "gone-server", "unknown");
    // A STDIO server whose methods declare more than one runAs is a conflict; the same rows over HTTP are valid.
    sealBase();
    registry.declareMcpToolIdentities({ "example-server": { tools: { read: { runAs: "inherit" }, write: { visibleTo: ["reader"], runAs: "writer" } } } });
    registry.validateMcpToolIdentities(MCP_CATALOG);
    const conflict = failure(() => registry.validateMcpToolIdentities({ ...MCP_CATALOG, "example-server": { transport: "stdio" } }));
    assert.equal(conflict?.code, "MCP_STDIO_RUN_AS_CONFLICT", JSON.stringify(conflict));
    assert.match(conflict.message, /read=inherit.*write=writer/);
});

test("validation needs the sealed registry and acquires no token", () => {
    registerBase();
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory()), "seal");
    sealIdentityRegistry({ env: {} });
    registry.declareToolIdentity("tool:example_tool", { visibleTo: ["reader"], runAs: "writer" });
    registry.validateToolIdentityDeclarations(inventory({ builtins: [] }));
    assert.equal(tokenRequests, 0, "validation never asks a provider for a token");
});

// ── Built-in replacement (toolScopeOverrides) ──────────────────────

test("built-in overrides: omitted is every configured identity, [reader] replaces, both admits both, [] admits nobody; the executor is always default", () => {
    sealBase();
    declareBuiltins();
    registry.validateToolIdentityDeclarations(inventory({ toolScopeOverrides: { wait: ["reader"], ask_user: ["default", "reader"], bash: [] } }));
    assert.deepEqual(view("builtin:view"), { visibleTo: ALL_IDS, runAs: DEFAULT_EXACT }, "omitted: every configured identity");
    assert.deepEqual(view("builtin:wait"), { visibleTo: ["reader"], runAs: DEFAULT_EXACT }, "[reader] replaces default");
    assert.deepEqual(view("builtin:ask_user"), { visibleTo: ["default", "reader"], runAs: DEFAULT_EXACT }, "both run as default");
    assert.deepEqual(view("builtin:bash"), { visibleTo: [], runAs: DEFAULT_EXACT }, "[] admits nobody, default included");
    assert.equal(registry.toolIdentityDeclaration("builtin:bash").source, "override");
    // Overrides are built-in only: an undeclared deployment tool or MCP method gets no row from them.
    assert.equal(view("tool:example_tool"), null);
    assert.equal(registry.mcpToolIdentityDeclaration("example-server", "list_items"), null);
});

test("built-in overrides: non-built-in keys, non-arrays, unknown or duplicate ids and executor changes fail startup", () => {
    sealBase();
    declareBuiltins();
    const bad = [
        [{ example_tool: ["default"] }, "example_tool"],
        [{ "tool:example_tool": ["default"] }, "tool:example_tool"],
        [{ "example-server": ["default"] }, "example-server"],
        [{ not_a_builtin: [] }, "not_a_builtin"],
        [{ wait: undefined }, "wait"],
        [{ wait: null }, "wait"],
        [{ wait: { visibleTo: ["default"], runAs: "writer" } }, "wait"],
        [{ wait: { visibleTo: ["reader"] } }, "wait"],
        [{ wait: "default" }, "wait"],
        [{ wait: ["ghost"] }, "ghost"],
        [{ wait: ["reader", "reader"] }, "duplicate"],
        [{ wait: [7] }, "wait"],
    ];
    for (const [overrides, part] of bad) {
        assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ toolScopeOverrides: overrides })), "toolScopeOverrides", part);
    }
    for (const overrides of [[], "wait", 3]) {
        assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ toolScopeOverrides: overrides })), "toolScopeOverrides");
    }
    // A failed validation installed nothing: wait still has no override (every configured identity).
    registry.validateToolIdentityDeclarations(inventory());
    assert.deepEqual(view("builtin:wait").visibleTo, ALL_IDS);
});

test("PilotSwarm's own tool modules declare fixed-default built-ins, including the tools that used to be ambient-direct", async () => {
    sealBase();
    const { createResourceManagerTools } = await import("../../dist/resourcemgr-tools.js");
    const { createDecideTool } = await import("../../dist/decision-tools.js");
    const { ManagedSession } = await import("../../dist/managed-session.js");
    createResourceManagerTools({ catalog: null, duroxideClient: null, blobStore: null });
    createDecideTool({ sessionId: "s", agentId: null, host: {}, readCatalog: async () => ({}), warn() {} });
    ManagedSession.systemToolDefs();
    for (const name of ["get_infrastructure_stats", "scale_workers", "decide", "wait"]) {
        assert.deepEqual(view(`builtin:${name}`), { visibleTo: ALL_IDS, runAs: DEFAULT_EXACT }, name);
    }
});

test("the worker validates toolScopeOverrides right after sealing: a bad value stops it, a good one is stored", (t) => {
    const root = mkdtempSync(join(tmpdir(), "ps-tool-identity-"));
    const make = (toolScopeOverrides) => {
        registerBase();
        return new sdk.PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true, sessionStateDir: join(root, "sessions"), toolScopeOverrides });
    };
    t.after(() => { resetIdentityRegistryForTests(); resetUserSessionSettingsForTests(); });
    for (const overrides of [{ bash: "default" }, { bash: null }, { bash: undefined }, { bash: { runAs: "writer" } }, { bash: ["ghost"] },
        { not_a_builtin: [] }, { "tool:example_tool": ["default"] }]) {
        const error = failure(() => make(overrides));
        assert.ok(error, `the worker refuses ${JSON.stringify(overrides)}`);
        assert.equal(error.code, INVALID, error.message);
        assert.match(error.message, /toolScopeOverrides/);
    }
    make({ bash: ["default", "reader"], wait: [] });
    assert.deepEqual(view("builtin:bash"), { visibleTo: ["default", "reader"], runAs: DEFAULT_EXACT });
    assert.deepEqual(view("builtin:wait").visibleTo, [], "PilotSwarm's session built-ins are known at construction");
    assert.deepEqual(view("builtin:grep").visibleTo, ALL_IDS, "an omitted CLI built-in is visible to every configured identity");
});
