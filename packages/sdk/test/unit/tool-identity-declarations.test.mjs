/**
 * WO-TOOL-DECL step 1: typed, binding-keyed tool identity declarations and the built-in caller overrides
 * (toolScopeOverrides). Startup validation only: nothing here dispatches a tool or acquires a token.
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
const MCP = ["example-server", "other-server"];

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
    return { builtins: BUILTINS, tools: TOOLS, mcpServers: MCP, ...extra };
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
    return d && plain({ callableFrom: d.callableFrom, runAs: d.runAs, allowedPairs: d.allowedPairs });
};
const DEFAULT_EXACT = { kind: "exact", id: "default" };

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
    for (const name of ["declareToolIdentity", "toolIdentityDeclaration", "declaredToolIdentities", "validateToolIdentityDeclarations"]) {
        assert.equal(typeof registry[name], "function", `identity-registry exports ${name}`);
        assert.equal(sdk[name], registry[name], `the package exports ${name}`);
    }
    assert.equal(typeof registry.builtinToolIdentity, "function", "the shared fixed-default built-in helper exists");
    assert.deepEqual([...sdk.COPILOT_CLI_BUILTIN_TOOL_NAMES].sort(), ["apply_patch", "bash", "create", "edit", "glob", "grep", "list_bash",
        "read_bash", "rg", "skill", "sql", "stop_bash", "task", "view", "web_fetch", "write_bash"]);
});

test("default-only startup passes: built-ins run as default for default; a known binding without a declaration is the compatibility default", () => {
    resetIdentityRegistryForTests();
    sealIdentityRegistry({ env: {} });
    declareBuiltins();
    registry.validateToolIdentityDeclarations(inventory());
    assert.deepEqual(view("builtin:wait"), { callableFrom: ["default"], runAs: DEFAULT_EXACT, allowedPairs: [["default", "default"]] });
    assert.deepEqual(view("tool:example_tool"), { callableFrom: ["default"], runAs: DEFAULT_EXACT, allowedPairs: [] });
    assert.deepEqual(view("mcp:example-server"), { callableFrom: ["default"], runAs: DEFAULT_EXACT, allowedPairs: [] });
    assert.equal(registry.toolIdentityDeclaration("tool:not_in_inventory"), null, "a missing catalog entry is not omission");
    assert.equal(registry.toolIdentityDeclaration("mcp:not-in-inventory"), null);
    assert.equal(registry.toolIdentityDeclaration("builtin:not_a_builtin"), null);
    const listed = registry.declaredToolIdentities();
    for (const binding of ["builtin:wait", "builtin:bash", "tool:example_tool", "mcp:example-server"]) assert.ok(listed.has(binding), binding);
});

test("none, inherit and exact normalize to a tagged executor; caller and pair ids stay raw", () => {
    sealBase();
    declareBuiltins();
    registry.declareToolIdentity("tool:example_tool", { callableFrom: ["default", "reader"], runAs: "none" });
    registry.declareToolIdentity("tool:other_tool", { callableFrom: ["reader", "owner"], runAs: "inherit" });
    registry.declareToolIdentity("mcp:example-server", { callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"]] });
    registry.validateToolIdentityDeclarations(inventory());
    assert.deepEqual(view("tool:example_tool"), { callableFrom: ["default", "reader"], runAs: { kind: "none" }, allowedPairs: [] });
    assert.deepEqual(view("tool:other_tool"), { callableFrom: ["reader", "owner"], runAs: { kind: "inherit" }, allowedPairs: [] });
    assert.deepEqual(view("mcp:example-server"), { callableFrom: ["reader"], runAs: { kind: "exact", id: "writer" }, allowedPairs: [["reader", "writer"]] });
    const stored = registry.toolIdentityDeclaration("mcp:example-server");
    assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.callableFrom) && Object.isFrozen(stored.allowedPairs), "lookups are frozen");
    // Declaring the same row again is idempotent; a different row for the same binding is a conflict.
    registry.declareToolIdentity("tool:example_tool", { callableFrom: ["default", "reader"], runAs: "none" });
    assertInvalid(() => registry.declareToolIdentity("tool:example_tool", { callableFrom: ["default"], runAs: "none" }), "tool:example_tool");
    // The same name in another origin is another binding.
    registry.declareToolIdentity("mcp:example_tool", { callableFrom: ["writer"], runAs: "inherit" });
    assert.deepEqual(view("tool:example_tool").callableFrom, ["default", "reader"]);
});

test("identities literally named none and inherit are exact targets only through exact:none and exact:inherit", () => {
    sealBase({ extra: ["none", "inherit"] });
    registry.declareToolIdentity("tool:example_tool", { callableFrom: ["none", "inherit"], runAs: "exact:none" });
    registry.declareToolIdentity("tool:other_tool", { callableFrom: ["none"], runAs: "exact:inherit", allowedPairs: [["none", "inherit"]] });
    registry.declareToolIdentity("mcp:example-server", { callableFrom: ["none"], runAs: "none" });
    registry.declareToolIdentity("mcp:other-server", { callableFrom: ["inherit"], runAs: "inherit" });
    registry.validateToolIdentityDeclarations(inventory({ builtins: [] }));
    assert.deepEqual(view("tool:example_tool").runAs, { kind: "exact", id: "none" });
    assert.deepEqual(view("tool:other_tool").runAs, { kind: "exact", id: "inherit" });
    assert.deepEqual(view("mcp:example-server").runAs, { kind: "none" }, "raw none is the operator, not the identity");
    assert.deepEqual(view("mcp:other-server").runAs, { kind: "inherit" }, "raw inherit is the operator, not the identity");
    for (const runAs of ["exact:writer", "exact:", "exact:None", "Exact:none", "", "  "]) {
        assertInvalid(() => registry.declareToolIdentity("tool:bad_escape", { callableFrom: ["default"], runAs }), "tool:bad_escape");
    }
    // Without a registered identity named none, exact:none names an unknown identity.
    declareThenSeal(() => registry.declareToolIdentity("tool:example_tool", { callableFrom: ["default"], runAs: "exact:none" }));
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ builtins: [] })), "tool:example_tool", "none");
});

test("[] is a legal deny-all row: it stays [] (never omission) and its identities are still checked", () => {
    sealBase();
    registry.declareToolIdentity("tool:example_tool", { callableFrom: [], runAs: "writer", allowedPairs: [["reader", "writer"]] });
    registry.declareToolIdentity("mcp:example-server", { callableFrom: [], runAs: "none" });
    registry.validateToolIdentityDeclarations(inventory({ builtins: [] }));
    assert.deepEqual(view("tool:example_tool").callableFrom, []);
    assert.deepEqual(view("mcp:example-server"), { callableFrom: [], runAs: { kind: "none" }, allowedPairs: [] });
    assert.deepEqual(plain(registry.declaredToolIdentities().get("tool:example_tool").callableFrom), []);
    assert.notEqual(registry.toolIdentityDeclaration("tool:example_tool").source, "omitted");
    // A disabled row naming an unknown identity still fails startup.
    declareThenSeal(() => registry.declareToolIdentity("tool:example_tool", { callableFrom: [], runAs: "ghost" }));
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ builtins: [] })), "tool:example_tool", "ghost");
    declareThenSeal(() => registry.declareToolIdentity("tool:example_tool", { callableFrom: [], runAs: "writer", allowedPairs: [["ghost", "writer"]] }));
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ builtins: [] })), "tool:example_tool", "ghost");
});

test("unknown caller, exact target or pair endpoint fails startup naming the binding and the id", () => {
    const cases = [
        ["unknown caller", { callableFrom: ["default", "ghost"], runAs: "inherit" }],
        ["unknown exact target", { callableFrom: ["reader"], runAs: "ghost" }],
        ["unknown pair caller", { callableFrom: ["reader"], runAs: "writer", allowedPairs: [["ghost", "writer"]] }],
        ["unknown pair executor", { callableFrom: ["reader"], runAs: "ghost", allowedPairs: [["reader", "ghost"]] }],
    ];
    for (const [label, declaration] of cases) {
        declareThenSeal(() => registry.declareToolIdentity("mcp:example-server", declaration));
        const error = assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ builtins: [] })), "mcp:example-server", "ghost");
        assert.ok(error, label);
    }
    // Declared after the seal, an unknown identity fails at once as well.
    sealBase();
    assertInvalid(() => registry.declareToolIdentity("tool:example_tool", { callableFrom: ["ghost"], runAs: "inherit" }), "tool:example_tool", "ghost");
});

test("malformed, partial, duplicate and old-shape rows fail with the binding and the reason", () => {
    sealBase();
    const bad = [
        [{ callableFrom: ["default", "default"], runAs: "inherit" }, "duplicate"],
        [{ callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"], ["reader", "writer"]] }, "duplicate"],
        [{ callableFrom: ["default"] }, "runAs"],
        [{ runAs: "inherit" }, "callableFrom"],
        [{ callableFrom: "default", runAs: "inherit" }, "callableFrom"],
        [{ callableFrom: ["Default"], runAs: "inherit" }, "callableFrom"],
        [{ callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader"]] }, "allowedPairs"],
        [{ callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "owner"]] }, "allowedPairs"],
        [{ callableFrom: ["reader"], runAs: "none", allowedPairs: [["reader", "writer"]] }, "allowedPairs"],
        [{ callableFrom: ["reader"], runAs: "inherit", extra: true }, "extra"],
        [{ callableFrom: ["reader"], runAs: "inherit", identityScope: "inherit" }, "identityScope"],
        ["none", "callableFrom"],
        ["inherit", "callableFrom"],
        [["reader"], "callableFrom"],
        [null, "callableFrom"],
        [undefined, "callableFrom"],
    ];
    for (const [declaration, reason] of bad) {
        assertInvalid(() => registry.declareToolIdentity("tool:example_tool", declaration), "tool:example_tool", reason);
    }
    assert.equal(registry.toolIdentityDeclaration("tool:example_tool"), null, "no failed declaration was stored");
    // Bindings: origin-qualified canonical keys only; MCP is per server, never per method.
    for (const binding of ["example_tool", "plugin:example_tool", "tool:", "tool:a b", "mcp:example-server/list_items", "mcp:example-server/"]) {
        assertInvalid(() => registry.declareToolIdentity(binding, { callableFrom: ["default"], runAs: "inherit" }), binding);
    }
    assertInvalid(() => registry.toolIdentityDeclaration("mcp:example-server/list_items"), "mcp:example-server/list_items");
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ mcpServers: ["example-server/list_items"] })), "example-server/list_items");
    // Duplicate inventory entries and built-in rows declared as deployment rows.
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory({ tools: ["example_tool", "example_tool"] })), "example_tool", "duplicate");
    assertInvalid(() => registry.declareToolIdentity("builtin:wait", { callableFrom: ["default"], runAs: "default" }), "builtin:wait");
});

test("a declared binding missing from the inventory fails startup (unknown binding)", () => {
    sealBase();
    registry.declareToolIdentity("tool:gone_tool", { callableFrom: ["default"], runAs: "inherit" });
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory()), "tool:gone_tool", "unknown");
    sealBase();
    registry.declareToolIdentity("mcp:gone-server", { callableFrom: [], runAs: "none" });
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory()), "mcp:gone-server", "unknown");
});

test("validation needs the sealed registry and acquires no token", () => {
    registerBase();
    assertInvalid(() => registry.validateToolIdentityDeclarations(inventory()), "seal");
    sealIdentityRegistry({ env: {} });
    registry.declareToolIdentity("tool:example_tool", { callableFrom: ["reader"], runAs: "writer", allowedPairs: [["reader", "writer"]] });
    registry.validateToolIdentityDeclarations(inventory({ builtins: [] }));
    assert.equal(tokenRequests, 0, "validation never asks a provider for a token");
});

// ── Built-in replacement (toolScopeOverrides) ──────────────────────

test("built-in overrides: omitted keeps default, [reader] replaces, both admits both, [] admits nobody; the executor is always default", () => {
    sealBase();
    declareBuiltins();
    registry.validateToolIdentityDeclarations(inventory({ toolScopeOverrides: { wait: ["reader"], ask_user: ["default", "reader"], bash: [] } }));
    assert.deepEqual(view("builtin:view"), { callableFrom: ["default"], runAs: DEFAULT_EXACT, allowedPairs: [["default", "default"]] }, "omitted: default only");
    assert.deepEqual(view("builtin:wait"), { callableFrom: ["reader"], runAs: DEFAULT_EXACT, allowedPairs: [["reader", "default"]] }, "[reader] replaces default");
    assert.deepEqual(view("builtin:ask_user"), { callableFrom: ["default", "reader"], runAs: DEFAULT_EXACT,
        allowedPairs: [["default", "default"], ["reader", "default"]] }, "both run as default");
    assert.deepEqual(view("builtin:bash"), { callableFrom: [], runAs: DEFAULT_EXACT, allowedPairs: [] }, "[] admits nobody, default included");
    assert.equal(registry.toolIdentityDeclaration("builtin:bash").source, "override");
    // No implicit reader-to-default pair for deployment tools or MCP servers.
    assert.deepEqual(view("tool:example_tool").allowedPairs, []);
    assert.deepEqual(view("mcp:example-server").allowedPairs, []);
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
        [{ wait: { callableFrom: ["default"], runAs: "writer" } }, "wait"],
        [{ wait: { callableFrom: ["reader"], allowedPairs: [["reader", "writer"]] } }, "wait"],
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
    // A failed validation installed nothing: wait is still default-only.
    registry.validateToolIdentityDeclarations(inventory());
    assert.deepEqual(view("builtin:wait").callableFrom, ["default"]);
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
        assert.deepEqual(view(`builtin:${name}`), { callableFrom: ["default"], runAs: DEFAULT_EXACT, allowedPairs: [["default", "default"]] }, name);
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
    assert.deepEqual(view("builtin:bash"), { callableFrom: ["default", "reader"], runAs: DEFAULT_EXACT,
        allowedPairs: [["default", "default"], ["reader", "default"]] });
    assert.deepEqual(view("builtin:wait").callableFrom, [], "PilotSwarm's session built-ins are known at construction");
    assert.deepEqual(view("builtin:grep").callableFrom, ["default"], "an omitted CLI built-in stays default-only");
});
