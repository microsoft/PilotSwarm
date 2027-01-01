/**
 * Ruling on rows that bind later (IDENT-MANIFEST bite B5): a tool identity row binds to its (origin, exact name), and
 * only to a tool the worker's real inventory listed when it last validated (worker start, each package refresh).
 * - A tool registered later (a late registerTools) under a declared row's name is bound by no row: hidden from the offer,
 *   refused on a direct call (TOOL_UNDECLARED), its handler never runs, until a validation lists it.
 * - A package tool never takes a deployment "tool:<name>" row by its name: it needs its own "package:<id>/<name>" row. A
 *   same-name package tool stays undeclared; the deployment tool keeps its row.
 * - A row naming an absent tool is a warning and grants nothing.
 * The worker part starts a real PilotSwarmWorker over fake storage edges and registers, starts and refreshes as a
 * deployment does.
 *
 * Run: node --test test/unit/tool-identity-bound-origin.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as registry from "../../dist/identity-registry.js";
import { evaluateToolIdentity, guardToolIdentityHandlers, toolIdentityBinding } from "../../dist/tool-identity-check.js";
import { runtimeStorageProviders } from "../../dist/storage-providers.js";
import { PilotSwarmWorker } from "../../dist/worker.js";

const markPackageTool = registry.markPackageTool ?? (() => assert.fail("identity-registry does not export markPackageTool"));

function counted(name) {
    const tool = { name, description: name, parameters: { type: "object", properties: {} }, calls: 0 };
    tool.handler = async () => { tool.calls++; return `${name}-ran`; };
    return tool;
}

function install({ seal = true } = {}) {
    registry.resetIdentityRegistryForTests();
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true });
    registry.declareNoInteractionPolicy();
    for (const name of ["kept", "late_tool", "shadow", "gone"]) registry.declareToolIdentity(`tool:${name}`, { runAs: "inherit" });
    registry.declareToolIdentity("package:pkg-a/pkg_ok", { runAs: "inherit" });
    // A worker seals the registry itself, in its constructor.
    if (seal) registry.sealIdentityRegistry({ env: {} });
}

/** What a session sees of a tool: is it offered (the offer filter's decision), and what a direct call returns. */
async function session(tool) {
    const binding = toolIdentityBinding(tool);
    const offered = evaluateToolIdentity({ binding, callerIdentityId: "default", tool: tool.name,
        undeclared: binding === null && !registry.isBuiltinToolDefinition(tool) }).ok;
    const [guarded] = guardToolIdentityHandlers([tool], { resolveCaller: async () => "default" });
    const result = await guarded.handler({}, {});
    return { offered, result: typeof result === "string" ? result : result?.textResultForLlm ?? JSON.stringify(result) };
}

test("a row binds only to a listed (origin, name): absent rows grant nothing; a package tool never takes a deployment row", async () => {
    install();
    const declared = registry.validateToolIdentityDeclarations({ builtins: [], tools: ["kept", "shadow"], packageTools: { "pkg-a": ["shadow", "pkg_ok"] } });
    assert.deepEqual([...declared.keys()].filter((key) => !key.startsWith("builtin:")).sort(), ["package:pkg-a/pkg_ok", "tool:kept", "tool:shadow"],
        "late_tool and gone name absent tools: not bound, no error");
    const kept = counted("kept");
    const deploymentShadow = counted("shadow");
    const late = counted("late_tool");
    const packageShadow = markPackageTool(counted("shadow"), "pkg-a");
    const packageOk = markPackageTool(counted("pkg_ok"), "pkg-a");
    assert.deepEqual(await session(kept), { offered: true, result: "kept-ran" });
    assert.deepEqual(await session(deploymentShadow), { offered: true, result: "shadow-ran" }, "the deployment tool keeps its row");
    assert.deepEqual(await session(packageOk), { offered: true, result: "pkg_ok-ran" }, "a package tool's own row binds it");
    for (const tool of [late, packageShadow]) {
        const seen = await session(tool);
        assert.equal(seen.offered, false, `${tool.name}: hidden`);
        assert.match(seen.result, /TOOL_UNDECLARED|no identity declaration/, `${tool.name}: refused on a direct call`);
    }
    assert.equal(late.calls + packageShadow.calls, 0, "no handler ran");
    assert.equal(registry.toolIdentityDeclaration("tool:gone"), null, "an absent tool's row grants nothing");
});

// ── The worker: bind at start, a late registerTools, a package refresh ─────────

const STORAGE_PROVIDER = "bound-origin-fake";
const factStore = new Proxy({}, {
    get: (_, prop) => (prop === "then" ? undefined : async () => (prop === "initialize" || prop === "close" ? undefined : null)),
});
const catalog = {
    async initialize() {}, async close() {}, async getSession() { return null; }, async listSessions() { return []; },
    async updateSession() {}, async recordEvents() {}, async workerHeartbeat() {},
};

test("a started worker binds its registered tools; a late registerTools and a package tool named like a deployment row stay undeclared", async (t) => {
    install({ seal: false });
    runtimeStorageProviders[STORAGE_PROVIDER] = {
        id: STORAGE_PROVIDER,
        capabilities: { enhancedFactStore: false, graphStore: false, embeddingSupport: false },
        async createSessionCatalog() { return catalog; },
        async createFactStore() { return factStore; },
    };
    t.after(() => { delete runtimeStorageProviders[STORAGE_PROVIDER]; });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-bound-origin-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        storageConfig: {
            runtime: { provider: STORAGE_PROVIDER, url: "sqlite::memory:", useManagedIdentity: false },
            duroxide: { provider: "postgres", url: "sqlite::memory:", useManagedIdentity: false },
        },
        disableManagementAgents: true,
        sessionStateDir: path.join(root, "sessions"),
        workerNodeId: "bound-origin",
    });
    const kept = counted("kept");
    worker.registerTools([kept]);
    await worker.start();
    t.after(async () => { await worker.stop(); });
    assert.deepEqual(await session(kept), { offered: true, result: "kept-ran" }, "registered before start: bound at start");

    // A late registerTools: the row "tool:late_tool" existed, but no tool of that name was registered when it was bound.
    const late = counted("late_tool");
    worker.registerTools([late]);
    const lateSeen = await session(late);
    assert.equal(lateSeen.offered, false, "hidden");
    assert.match(lateSeen.result, /TOOL_UNDECLARED/, "refused on a direct call");
    assert.equal(late.calls, 0);

    // A package refresh adds a tool named like a deployment row ("shadow") and one with its own package row.
    const packageShadow = markPackageTool(counted("shadow"), "pkg-a");
    const packageOk = markPackageTool(counted("pkg_ok"), "pkg-a");
    worker._agentPackageToolsByPackage = new Map([["pkg-a", new Map([["shadow", packageShadow], ["pkg_ok", packageOk]])]]);
    worker._agentPackageTools = new Map([["shadow", packageShadow], ["pkg_ok", packageOk]]);
    const before = registry.mcpToolPolicyGeneration();
    worker._validateToolIdentities("refresh");
    worker._pushMergedToolRegistry();
    assert.ok(registry.mcpToolPolicyGeneration() > before, "the new bound set is published under a new generation");
    const shadowSeen = await session(packageShadow);
    assert.equal(shadowSeen.offered, false, "a package tool never takes the deployment row by its name");
    assert.match(shadowSeen.result, /TOOL_UNDECLARED/);
    assert.equal(packageShadow.calls, 0);
    assert.deepEqual(await session(packageOk), { offered: true, result: "pkg_ok-ran" });
    assert.deepEqual(await session(kept), { offered: true, result: "kept-ran" }, "the deployment tool is unchanged");
    // The refresh validated the real inventory again: the late registration is listed now and its own row binds it.
    assert.deepEqual(await session(late), { offered: true, result: "late_tool-ran" });
    assert.equal(registry.toolIdentityDeclaration("tool:gone"), null, "a row naming an absent tool still grants nothing");
});

test("a package refresh that re-imports an unchanged tool object keeps its marked copy (FB033 identity)", () => {
    const constant = counted("constant_tool");
    const first = markPackageTool(constant, "pkg-a");
    assert.notEqual(first, constant, "marking never changes the package's own object");
    assert.equal(markPackageTool(constant, "pkg-a"), first, "the same unchanged export keeps one marked copy across reloads");
    assert.notEqual(markPackageTool(constant, "pkg-b"), first, "another package's origin is another copy");
    constant.handler = async () => "replaced";
    const changed = markPackageTool(constant, "pkg-a");
    assert.notEqual(changed, first, "a changed export is marked again");
    assert.equal(changed.handler, constant.handler);
});

test("a reused marked copy never carries one package's binding to another package, nor any identity", async () => {
    install();
    // One export object that two packages both ship (a shared module): only pkg-a has a row for it.
    const shared = counted("pkg_ok");
    registry.validateToolIdentityDeclarations({ builtins: [], tools: [], packageTools: { "pkg-a": ["pkg_ok"], "pkg-b": ["pkg_ok"] } });
    const a = markPackageTool(shared, "pkg-a");
    const b = markPackageTool(shared, "pkg-b");
    assert.notEqual(b, a, "the cache is keyed by (tool object, package id): pkg-b never gets pkg-a's copy");
    assert.equal(markPackageTool(shared, "pkg-a"), a);
    assert.deepEqual(await session(b), { offered: false, result: "TOOL_UNDECLARED: Tool 'pkg_ok' has no identity declaration; nothing was called." },
        "pkg-b's copy binds package:pkg-b/pkg_ok (no row), never pkg-a's row");
    assert.equal(shared.calls, 0);
    assert.deepEqual(await session(a), { offered: true, result: "pkg_ok-ran" }, "pkg-a's copy keeps its own origin after pkg-b was marked");
    const [origin] = Object.getOwnPropertySymbols(a);
    assert.equal(Reflect.defineProperty(a, origin, { value: "pkg-b" }), false, "a marked copy's origin cannot be rewritten");
    assert.deepEqual(Reflect.ownKeys(a).filter((key) => key !== origin).sort(), Reflect.ownKeys(shared).sort(),
        "the copy holds the export's own fields and its package origin only: no caller or run-as identity is cached on it");
});
