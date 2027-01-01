// Test-only identity rows for suites that import the src modules (identity-registry.mjs works on dist only).
//
// A deployment, package or MCP tool without an identity row is offered to nobody and refused (TOOL_UNDECLARED,
// MCP_TOOL_UNDECLARED). These helpers declare the rows a deployment declares, and bind the tools of a stand-in package
// source the way a worker binds a package it loaded itself.
import {
    declareMcpToolIdentities, declareToolIdentity, markPackageTool, sealIdentityRegistry, setMcpPackagesInService, validateToolIdentityDeclarations,
} from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";

const ROW = Object.freeze({ runAs: "inherit" });

/** One "tool:<name>" row per deployment tool, visible to every identity and run as its caller. */
export function declareToolRows(...names) {
    for (const name of names) declareToolIdentity(`tool:${name}`, ROW);
}

/** One "package:<packageId>/<name>" row per tool of an agent package. */
export function declarePackageToolRows(packageId, ...names) {
    for (const name of names) declareToolIdentity(`package:${packageId}/${name}`, ROW);
}

/** Per-method rows of MCP servers: { <canonical server id>: [<method>, ...] }. A package server is "pkg:<packageId>/<name>". */
export function declareMcpRows(servers) {
    declareMcpToolIdentities(Object.fromEntries(Object.entries(servers).map(([server, methods]) =>
        [server, { tools: Object.fromEntries(methods.map(method => [method, ROW])) }])));
}

/** For a SessionManager without a worker: seal and bind the inventory a worker would bind at start. */
export function bindToolInventory({ tools = [], packageTools = {} } = {}) {
    sealIdentityRegistry();
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])], tools, packageTools,
    });
}

/**
 * Stand-in package sources given to a started worker: mark their tools with the package origin, declare their tool and
 * MCP rows, put them in service, and bind them together with the worker's own inventory. A package refresh of the worker binds its own
 * inventory again, so call this again after one.
 */
export function bindPackageSources(worker, ...sources) {
    const inventory = worker._toolIdentityInventory();
    const packageTools = { ...inventory.packageTools };
    for (const source of sources) {
        for (const [name, tool] of source.tools) source.tools.set(name, markPackageTool(tool, source.packageId));
        declarePackageToolRows(source.packageId, ...source.tools.keys());
        declareMcpRows(Object.fromEntries(Object.entries(source.mcpServers)
            .map(([name, server]) => [`pkg:${source.packageId}/${name}`, server.tools])));
        packageTools[source.packageId] = [...source.tools.keys()];
        worker._packageDirOwners.set(`/stand-in/${source.packageId}`, { packageId: source.packageId, scope: source.scope, owner: source.owner ?? null });
    }
    setMcpPackagesInService([...worker._packageDirOwners.values()].map((owner) => owner.packageId));
    validateToolIdentityDeclarations({ ...inventory, packageTools });
}
