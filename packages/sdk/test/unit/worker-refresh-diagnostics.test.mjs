/**
 * The worker's refresh diagnostics never log the error: a failed MCP policy refresh and a failed tool identity refresh
 * each log one fixed line, keep the last valid publication serving and do not throw. At startup the same failures still
 * stop the worker with the original error.
 *
 * The private methods are driven through the prototype with a stub `this` (a live worker needs a database). Harmless
 * markers only.
 *
 * Run: node --test test/unit/worker-refresh-diagnostics.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import { PilotSwarmWorker } from "../../dist/worker.js";

const MCP_WARNING = "[PilotSwarmWorker] MCP policy not published after a catalog change; the last valid one keeps serving.";
const TOOLS_WARNING = "[PilotSwarmWorker] tool identity rows not rebound after a package refresh; the last valid binding keeps serving.";
const METHODS = ["warn", "error", "log", "info", "debug"];
const URL_A = "https://a.example.test/mcp";
const URL_B = "https://b.example.test/mcp";

/** Every console call, with its whole argument list. */
async function capture(fn) {
    const captured = [];
    const saved = METHODS.map((m) => console[m]);
    for (const m of METHODS) console[m] = (...args) => { captured.push({ method: m, args }); };
    try {
        await fn();
    } finally {
        METHODS.forEach((m, i) => { console[m] = saved[i]; });
    }
    return captured;
}

const noMarker = (captured, marker, name) => {
    for (const { args } of captured) {
        for (const arg of args) assert.equal(String(arg).includes(marker), false, `${name}: the error text must not be logged`);
    }
};

/** A marker Error with a marker code; the credential field is built at run time, not a "name=value" literal. */
const markerError = (marker) => Object.assign(new Error(`${["pass", "word"].join("")}=${marker}`), { code: `${marker}-CODE` });

function install() {
    registry.resetIdentityRegistryForTests();
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true });
    registry.declareNoInteractionPolicy();
    registry.declareMcpToolIdentities({ srv: { tools: { read: { runAs: "inherit" } } } });
    registry.sealIdentityRegistry({ env: {} });
    registry.publishMcpToolPolicy({ catalog: { srv: { transport: "http", url: URL_A } } });
}

const publishMcp = (self, phase) => PilotSwarmWorker.prototype._publishMcpPolicy.call(self, phase);
const mcpWorker = ({ names = ["srv"], url = URL_B, targets = new Map() } = {}) => ({
    _loadedMcpServers: Object.fromEntries(names.map((name) => [name, { type: "http", url }])),
    _mcpCatalogServers: PilotSwarmWorker.prototype._mcpCatalogServers,
    _agentPackageMcpServersByPackage: new Map(),
    _packageDirOwners: new Map(),
    _mcpCredentialTargets: targets,
    _deploymentMcpNames: new Set(names),
    _mcpIdentityContexts: new Map(),
    _mcpUnpublishedServers: new Set(["stale"]),
});
const throwingTargets = (value) => ({ get() { throw value; } });

test("a failed MCP policy refresh logs only a fixed line, at the transport and the publication boundary", async () => {
    const cases = [
        { name: "a transport Error with a marker message and code", marker: "SENTINEL-MCP-ERR-1",
            self: () => mcpWorker({ targets: throwingTargets(markerError("SENTINEL-MCP-ERR-1")) }) },
        { name: "a transport that throws a string", marker: "SENTINEL-MCP-STR-2",
            self: () => mcpWorker({ targets: throwingTargets("SENTINEL-MCP-STR-2") }) },
        { name: "a publication refused for a server id", marker: "SENTINEL-MCP-PUB-3",
            self: () => mcpWorker({ names: ["srv", "SENTINEL-MCP-PUB-3 bad id"] }) },
    ];
    for (const { name, marker, self: make } of cases) {
        install();
        const before = registry.mcpToolPolicyGeneration();
        const self = make();
        const captured = await capture(() => publishMcp(self, "refresh"));
        noMarker(captured, marker, name);
        assert.deepEqual(captured, [{ method: "error", args: [MCP_WARNING] }], `${name}: exactly the fixed line`);
        assert.equal(registry.mcpToolPolicyGeneration(), before, `${name}: nothing is published`);
        assert.equal(registry.mcpPublishedBinding("srv")?.binding.url, URL_A, `${name}: the last valid binding keeps serving`);
        assert.equal(self._mcpUnpublishedServers.has("srv"), true, `${name}: the changed server is offered no methods`);
        assert.equal(self._mcpUnpublishedServers.has("stale"), false, `${name}: the unpublished set is rebuilt`);

        install();
        const startup = make();
        let thrown = null;
        const atStart = await capture(() => { try { publishMcp(startup, "startup"); } catch (error) { thrown = error; } });
        assert.equal(thrown instanceof Error, true, `${name}: at startup the failure stops the worker`);
        assert.equal(registry.mcpPublishedBinding("srv")?.binding.url, URL_A, `${name}: a failed startup publishes nothing`);
        assert.deepEqual(atStart, [], `${name}: startup logs nothing itself`);
    }

    install();
    const before = registry.mcpToolPolicyGeneration();
    const ok = mcpWorker();
    const captured = await capture(() => publishMcp(ok, "refresh"));
    assert.deepEqual(captured, [], "a successful refresh logs nothing");
    assert.equal(registry.mcpToolPolicyGeneration() > before, true, "a successful refresh publishes");
    assert.equal(registry.mcpPublishedBinding("srv")?.binding.url, URL_B);
    assert.equal(ok._mcpUnpublishedServers.size, 0, "a successful refresh clears the unpublished set");
});

const validateTools = (self, phase) => PilotSwarmWorker.prototype._validateToolIdentities.call(self, phase);
const toolsWorker = (inventory) => ({
    _toolIdentityInventory: inventory,
    _agentPackageToolsByPackage: new Map(),
    _toolIdentityInventoryLogged: new Set(),
});

test("a failed tool identity refresh logs only a fixed line; at startup it still throws", async () => {
    const cases = [
        { name: "an inventory Error with a marker message and code", marker: "SENTINEL-TOOL-ERR-4",
            error: markerError("SENTINEL-TOOL-ERR-4"), inventory: (error) => () => { throw error; } },
        { name: "an inventory that throws a string", marker: "SENTINEL-TOOL-STR-5",
            error: "SENTINEL-TOOL-STR-5", inventory: (error) => () => { throw error; } },
        { name: "a validation refused for a tool name", marker: "SENTINEL-TOOL-VAL-6", error: null,
            inventory: () => () => ({ builtins: [], tools: ["SENTINEL-TOOL-VAL-6 bad name"], packageTools: {} }) },
    ];
    for (const { name, marker, error, inventory } of cases) {
        install();
        let result = "unset";
        const captured = await capture(() => { result = validateTools(toolsWorker(inventory(error)), "refresh"); });
        assert.equal(result, undefined, `${name}: a refresh does not throw`);
        noMarker(captured, marker, name);
        assert.deepEqual(captured, [{ method: "error", args: [TOOLS_WARNING] }], `${name}: exactly the fixed line`);

        let thrown = null;
        const atStart = await capture(() => { try { validateTools(toolsWorker(inventory(error)), "start"); } catch (e) { thrown = e; } });
        if (error !== null) assert.equal(thrown, error, `${name}: at start the original error stops the worker`);
        else assert.equal(String(thrown?.message).includes(marker), true, `${name}: at start the validation error stops the worker`);
        assert.deepEqual(atStart, [], `${name}: start logs nothing itself`);
    }

    install();
    const ok = await capture(() => validateTools(toolsWorker(() => ({ builtins: [], tools: [], packageTools: {} })), "refresh"));
    assert.deepEqual(ok, [], "a successful refresh logs nothing");
});
