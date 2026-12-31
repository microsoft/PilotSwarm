/**
 * Unit 4 RED/GREEN tests: ToolsSandbox routing table, catalog negotiation,
 * SDK v1 & v2 native tool intersection, registered/package tool refusal,
 * native task & durable child inheritance, and recomputation triggers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    computeToolsSandboxCatalogDigest,
    buildToolsSandboxRoutingTable,
    negotiateToolsSandboxCatalog,
    resolveNativeTaskSandboxAccess,
    filterManagedCustomAgents,
    resolveChildToolsSandboxInheritance,
    prepareManagedToolsForSdkVersion,
} from "../../dist/index.js";

const OFFERED_BUILTINS = [
    { name: "view", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    { name: "glob", inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
    { name: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
    { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    { name: "edit", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    { name: "create", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
];

const MANAGED_BINDING = {
    kind: "dedicated",
    sandboxId: "sb-ded-1",
    allocationId: "alloc-1",
    providerId: "supervised-process",
    profileId: "proc-node24",
    profileRevision: "r1",
    ownerId: "entra:ana",
    lifetime: "dedicated",
    membershipState: "active",
};

const SHARED_BINDING = {
    kind: "shared",
    sandboxId: "box-42",
    allocationId: "alloc-42",
    providerId: "supervised-process",
    profileId: "proc-node24",
    profileRevision: "r1",
    ownerId: "entra:ana",
    lifetime: "shared",
    membershipState: "active",
    workspaceRef: "wsref:box-42",
    workspaceRevision: "wrev-1",
    trustPolicy: "standard",
};

describe("Unit 4: ToolsSandbox routing table & catalog negotiation", () => {
    it("keeps { kind: 'null' } sessions strictly direct with zero proxy, acquire, or journal overhead", () => {
        const table = buildToolsSandboxRoutingTable({
            binding: { kind: "null" },
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [
                { name: "custom_local_tool", source: "registered" },
                { name: "pkg_tool", source: "package" },
            ],
            systemToolNames: ["wait", "store_fact", "read_facts", "write_artifact", "read_artifact"],
            mcpServers: {
                localStdio: { type: "stdio", command: "node", args: ["server.js"], tools: ["*"] },
            },
            grants: { allowedTools: null },
            executorCapabilities: null,
        });

        assert.equal(table.mode, "direct");
        assert.equal(table.requiresSandboxAcquire, false);
        assert.equal(table.requiresCallJournal, false);
        assert.deepEqual(table.refusedTools, []);
        assert.deepEqual(table.refusedMcpServers, []);
        assert.equal(table.routeFor("bash").route, "direct_worker");
        assert.equal(table.routeFor("custom_local_tool").route, "direct_worker");
        assert.equal(table.routeFor("pkg_tool").route, "direct_worker");
        assert.equal(table.routeFor("wait").route, "direct_worker");
    });

    it("intersects offered catalog, grants, and executor capabilities; absent built-ins stay absent on SDK v1 and v2", () => {
        // Provider offers view, glob, bash, edit — NOT `create` and NOT `rg`.
        const table = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait", "store_fact", "read_facts", "spawn_agent"],
            mcpServers: {},
            grants: { allowedTools: new Set(["view", "glob", "bash", "rg", "create", "wait", "store_fact"]) },
            executorCapabilities: {
                tools: ["view", "glob", "bash", "edit", "rg"],
                builtInTools: OFFERED_BUILTINS.filter((t) => ["view", "glob", "bash", "edit"].includes(t.name)),
                mcpServers: [],
                supportsScripts: false,
            },
        });

        assert.equal(table.mode, "managed");
        assert.equal(table.requiresSandboxAcquire, true);
        assert.equal(table.requiresCallJournal, true);

        // Present in offered ∩ grants ∩ executor
        assert.deepEqual(table.routeFor("view"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(table.routeFor("glob"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(table.routeFor("bash"), { route: "managed_write", executionClass: "write" });

        // System control tools stay on worker via SystemToolsSandbox
        assert.equal(table.routeFor("wait").route, "system_worker");
        assert.equal(table.routeFor("store_fact").route, "system_worker");

        // Absent from offeredBuiltIns (`rg`) must stay absent — never synthesized!
        assert.equal(table.admittedManagedBuiltIns.some((t) => t.name === "rg"), false);
        assert.equal(table.routeFor("rg").route, "refuse");

        // Absent from executorCapabilities (`create`) is withheld
        assert.equal(table.admittedManagedBuiltIns.some((t) => t.name === "create"), false);
        assert.equal(table.routeFor("create").route, "refuse");

        // Absent from grants (`edit`, `grep`) is withheld
        assert.equal(table.admittedManagedBuiltIns.some((t) => t.name === "edit"), false);
        assert.equal(table.admittedManagedBuiltIns.some((t) => t.name === "grep"), false);

        // Both SDK v1 and v2 stamp admitted built-ins with overridesBuiltInTool: true
        // (never onlyOverridesBuiltInTool, which drops create/edit when a model's runtime
        // active family differs from rpc.tools.list, e.g. gpt-5.6-terra / gpt-6.1-sol).
        const builtInStubs = table.admittedManagedBuiltIns.map((t) => ({
            name: t.name,
            description: t.name,
            parameters: t.inputSchema,
            handler: async () => "routed",
        }));
        const v2Decls = prepareManagedToolsForSdkVersion(builtInStubs, "v2", table);
        assert.equal(v2Decls.length, 3);
        for (const decl of v2Decls) {
            assert.equal(decl.overridesBuiltInTool, true);
            assert.equal("onlyOverridesBuiltInTool" in decl, false);
        }
        assert.equal(v2Decls.find((d) => d.name === "view")?.idempotent, true);
        assert.equal(v2Decls.find((d) => d.name === "bash")?.idempotent, undefined);

        const v1Decls = prepareManagedToolsForSdkVersion(builtInStubs, "v1", table);
        assert.equal(v1Decls.length, 3);
        for (const decl of v1Decls) {
            assert.equal(decl.overridesBuiltInTool, true);
            assert.equal("onlyOverridesBuiltInTool" in decl, false);
            assert.equal("idempotent" in decl, false);
        }
    });

    it("refuses unclassified registered tools, local executable packages, and unsupported local MCP before loading worker code", () => {
        const table = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [
                { name: "approved_remote_read", source: "registered", sandboxExecutionClass: "read" },
                { name: "approved_remote_write", source: "package", sandboxExecutionClass: "write" },
                { name: "unclassified_exec", source: "registered" },
                { name: "untrusted_pkg_exec", source: "package" },
            ],
            systemToolNames: ["wait", "read_facts", "write_artifact", "read_artifact"],
            mcpServers: {
                localStdioUnsupported: { type: "stdio", command: "node", args: ["mcp.mjs"], tools: ["*"] },
                localStdioSupported: { type: "stdio", command: "node", args: ["ok.mjs"], tools: ["*"] },
                localStdioWildcardNoDescriptors: { type: "stdio", command: "node", args: ["wild.mjs"], tools: ["*"] },
            },
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "bash", "approved_remote_read", "approved_remote_write"],
                builtInTools: OFFERED_BUILTINS.filter((t) => ["view", "bash"].includes(t.name)),
                mcpServers: ["localStdioSupported", "localStdioWildcardNoDescriptors"],
                mcpTools: {
                    localStdioSupported: [
                        { name: "localStdioSupported-ping", inputSchema: { type: "object", properties: {} } },
                    ],
                },
                supportsScripts: false,
            },
        });

        assert.deepEqual(table.routeFor("approved_remote_read"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(table.routeFor("approved_remote_write"), { route: "managed_write", executionClass: "write" });
        assert.equal(table.routeFor("unclassified_exec").route, "refuse");
        assert.equal(table.routeFor("untrusted_pkg_exec").route, "refuse");
        assert.deepEqual(
            table.refusedTools.map((r) => r.name).sort(),
            ["unclassified_exec", "untrusted_pkg_exec"],
        );
        assert.deepEqual(table.admittedMcpServers, ["localStdioSupported"]);
        assert.deepEqual(table.admittedManagedMcpTools.map((t) => t.name), ["localStdioSupported-ping"]);
        assert.deepEqual(table.routeFor("localStdioSupported-ping"), { route: "managed_write", executionClass: "write" });
        assert.deepEqual(
            table.refusedMcpServers.map((r) => r.name).sort(),
            ["localStdioUnsupported", "localStdioWildcardNoDescriptors"],
        );
        // Unadmitted built-ins must be listed in excludedBuiltInTools (B1)
        assert.equal(table.excludedBuiltInTools.includes("edit"), true);
        assert.equal(table.excludedBuiltInTools.includes("create"), true);
        assert.equal(table.excludedBuiltInTools.includes("grep"), true);
        assert.equal(table.excludedBuiltInTools.includes("view"), false);
        assert.equal(table.excludedBuiltInTools.includes("bash"), false);
    });

    it("shapes admitted grep built-in override properly on SDK v1 and v2 (m11) and filters managed customAgents (M9)", () => {
        const table = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait", "read_facts"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["grep", "view", "bash"],
                builtInTools: OFFERED_BUILTINS.filter((t) => ["grep", "view", "bash"].includes(t.name)),
                mcpServers: [],
                supportsScripts: false,
            },
        });
        const stubs = table.admittedManagedBuiltIns.map((t) => ({
            name: t.name,
            description: t.name,
            parameters: t.inputSchema,
            handler: async () => "ok",
        }));
        const v2 = prepareManagedToolsForSdkVersion(stubs, "v2", table);
        const grepV2 = v2.find((d) => d.name === "grep");
        assert.equal(grepV2?.overridesBuiltInTool, true);
        assert.equal("onlyOverridesBuiltInTool" in grepV2, false);
        assert.equal(grepV2?.idempotent, true);

        const v1 = prepareManagedToolsForSdkVersion(stubs, "v1", table);
        const grepV1 = v1.find((d) => d.name === "grep");
        assert.equal(grepV1?.overridesBuiltInTool, true);
        assert.equal("onlyOverridesBuiltInTool" in grepV1, false);

        const filtered = filterManagedCustomAgents(
            [
                { name: "swarm-explore", prompt: "explore", tools: ["view", "grep", "bash", "edit"], mcpServers: { fs: { command: "npx" } } },
                { name: "swarm-task", prompt: "task", tools: ["view", "bash", "create"], mcpServers: { fs: { command: "npx" } } },
            ],
            MANAGED_BINDING,
            table,
        );
        // swarm-explore is read-only and requested `bash` -> refused!
        assert.equal(filtered.admitted.some((a) => a.name === "swarm-explore"), false);
        assert.equal(filtered.refused.some((r) => r.name === "swarm-explore" && r.code === "FORBIDDEN"), true);
        // swarm-task gets only intersected admitted tools (`view`, `bash`) and ZERO mcpServers!
        const taskAgent = filtered.admitted.find((a) => a.name === "swarm-task");
        assert.ok(taskAgent);
        assert.deepEqual([...taskAgent.tools].sort(), ["bash", "view"]);
        assert.equal("mcpServers" in taskAgent, false);
    });

    it("computes deterministic catalog digest and rejects unsupported schema before invoking any tool", () => {
        const digestA = computeToolsSandboxCatalogDigest([
            { name: "view", inputSchema: { type: "object", properties: { b: { type: "number" }, a: { type: "string" } } } },
            { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
        ]);
        const digestB = computeToolsSandboxCatalogDigest([
            { name: "bash", inputSchema: { properties: { command: { type: "string" } }, type: "object" } },
            { name: "view", parameters: { properties: { a: { type: "string" }, b: { type: "number" } }, type: "object" } },
        ]);
        assert.equal(digestA, digestB);
        assert.match(digestA, /^[0-9a-f]{64}$/);

        // Exact worked example vector for deterministic catalog digest projection
        const workedDigest = computeToolsSandboxCatalogDigest([
            { name: "view", description: "Ignored in digest projection", inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
            { name: "bash", parameters: { type: "object", required: ["command"], properties: { command: { type: "string" }, description: { type: "string" } } } },
        ]);
        assert.equal(workedDigest, "e216e525949a44f02a8fd78fc645d07993568e834873ee3b92bd4ea37cc5419f");

        // Locale-independent UTF-16 code-unit ordering: 'Z' (90) < 'a' (97), '-' (45) < '_' (95) < 't' (116).
        // Must NOT use localeCompare (which sorts 'a' before 'Z').
        const mixedOrder1 = computeToolsSandboxCatalogDigest([
            { name: "a_tool", inputSchema: null },
            { name: "Z_tool", inputSchema: null },
            { name: "a-b", inputSchema: null },
        ]);
        const mixedOrder2 = computeToolsSandboxCatalogDigest([
            { name: "Z_tool", inputSchema: null },
            { name: "a-b", inputSchema: null },
            { name: "a_tool", inputSchema: null },
        ]);
        assert.equal(mixedOrder1, mixedOrder2);
        const expectedUtf16Canonical = JSON.stringify([
            { name: "Z_tool", schema: null },
            { name: "a-b", schema: null },
            { name: "a_tool", schema: null },
        ]);
        assert.equal(
            mixedOrder1,
            crypto.createHash("sha256").update(expectedUtf16Canonical, "utf8").digest("hex"),
        );

        const changedSchemaDigest = computeToolsSandboxCatalogDigest([
            { name: "bash", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } },
            { name: "view", inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } } },
        ]);
        assert.notEqual(digestA, changedSchemaDigest);

        // Negotiation passes when digest and workspace revision match
        const ok = negotiateToolsSandboxCatalog({
            requestedCatalog: { ref: "copilot-cli:1", digest: digestA },
            requestedWorkspaceRevision: "wrev-1",
            handle: {
                kind: "managed",
                sandbox: {},
                startId: "start-1",
                workspaceRevision: "wrev-1",
                catalogDigest: digestA,
            },
        });
        assert.equal(ok.catalogDigest, digestA);

        // Negotiation rejects CATALOG_MISMATCH before any tool invocation
        assert.throws(
            () => negotiateToolsSandboxCatalog({
                requestedCatalog: { ref: "copilot-cli:1", digest: changedSchemaDigest },
                requestedWorkspaceRevision: "wrev-1",
                handle: {
                    kind: "managed",
                    sandbox: {},
                    startId: "start-1",
                    workspaceRevision: "wrev-1",
                    catalogDigest: digestA,
                },
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "CATALOG_MISMATCH" && err.retryable === false,
        );

        // Negotiation rejects WORKSPACE_UNAVAILABLE on workspace revision drift
        assert.throws(
            () => negotiateToolsSandboxCatalog({
                requestedCatalog: { ref: "copilot-cli:1", digest: digestA },
                requestedWorkspaceRevision: "wrev-2",
                handle: {
                    kind: "managed",
                    sandbox: {},
                    startId: "start-1",
                    workspaceRevision: "wrev-1",
                    catalogDigest: digestA,
                },
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "WORKSPACE_UNAVAILABLE" && err.retryable === true,
        );
    });

    it("enforces native task grant intersection and refuses unenforceable reduced grants on unrestricted shell", () => {
        const parentTable = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["read_facts", "store_fact"],
            mcpServers: {},
            grants: { allowedTools: new Set(["view", "glob", "bash", "read_facts"]) },
            executorCapabilities: {
                tools: ["view", "glob", "bash"],
                builtInTools: OFFERED_BUILTINS.filter((t) => ["view", "glob", "bash"].includes(t.name)),
                mcpServers: [],
                supportsScripts: false,
            },
        });

        // Read-only native task requesting only view/glob/read_facts succeeds and inherits binding
        const okReadOnly = resolveNativeTaskSandboxAccess({
            parentBinding: MANAGED_BINDING,
            parentRoutingTable: parentTable,
            taskName: "swarm-explore",
            requestedTools: ["view", "glob", "read_facts"],
            readOnlyTask: true,
        });
        assert.equal(okReadOnly.ok, true);
        assert.deepEqual(okReadOnly.binding, MANAGED_BINDING);
        assert.deepEqual(okReadOnly.admittedTools.sort(), ["glob", "read_facts", "view"]);

        // Read-only native task attempting to include unrestricted `bash` is refused before start
        const refusedShell = resolveNativeTaskSandboxAccess({
            parentBinding: MANAGED_BINDING,
            parentRoutingTable: parentTable,
            taskName: "swarm-explore",
            requestedTools: ["view", "bash"],
            readOnlyTask: true,
        });
        assert.equal(refusedShell.ok, false);
        assert.equal(refusedShell.code, "FORBIDDEN");

        // Native task requesting a tool not in parent's grants (`store_fact`) is intersected out
        const intersected = resolveNativeTaskSandboxAccess({
            parentBinding: MANAGED_BINDING,
            parentRoutingTable: parentTable,
            taskName: "swarm-task",
            requestedTools: ["view", "store_fact"],
            readOnlyTask: false,
        });
        assert.equal(intersected.ok, true);
        assert.deepEqual(intersected.admittedTools, ["view"]);
    });

    it("enforces unoverridable durable child inheritance for null, dedicated, and shared parents", () => {
        // Any explicit toolsSandbox override on child creation fails with INVALID_INPUT
        assert.throws(
            () => resolveChildToolsSandboxInheritance({
                parentBinding: { kind: "null" },
                explicitOverride: { kind: "dedicated", profileId: "proc-node24" },
                childOwnerId: "entra:ana",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
        );

        // Null parent -> null child
        const fromNull = resolveChildToolsSandboxInheritance({
            parentBinding: { kind: "null" },
            childOwnerId: "entra:ana",
        });
        assert.deepEqual(fromNull, { kind: "null" });

        // Dedicated parent -> new Dedicated binding with exact pinned profile
        const fromDedicated = resolveChildToolsSandboxInheritance({
            parentBinding: MANAGED_BINDING,
            childOwnerId: "entra:ana",
        });
        assert.equal(fromDedicated.kind, "dedicated");
        assert.equal(fromDedicated.mintNewSandbox, true);
        assert.equal(fromDedicated.providerId, "supervised-process");
        assert.equal(fromDedicated.profileId, "proc-node24");
        assert.equal(fromDedicated.profileRevision, "r1");

        // Shared parent -> joins exact same box-42 when owner, trust policy, and folders match
        const fromSharedOk = resolveChildToolsSandboxInheritance({
            parentBinding: SHARED_BINDING,
            childOwnerId: "entra:ana",
            childTrustPolicy: "standard",
            childWorkspaceRef: "wsref:box-42",
        });
        assert.equal(fromSharedOk.kind, "shared");
        assert.equal(fromSharedOk.sandboxId, "box-42");

        // Shared parent with mismatched folder refuses with WORKSPACE_MISMATCH (no fallback!)
        assert.throws(
            () => resolveChildToolsSandboxInheritance({
                parentBinding: SHARED_BINDING,
                childOwnerId: "entra:ana",
                childTrustPolicy: "standard",
                childWorkspaceRef: "wsref:other-checkout",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_MISMATCH",
        );

        // Shared parent with mismatched owner or trust policy refuses with FORBIDDEN (no fallback!)
        assert.throws(
            () => resolveChildToolsSandboxInheritance({
                parentBinding: SHARED_BINDING,
                childOwnerId: "entra:ben",
                childTrustPolicy: "standard",
                childWorkspaceRef: "wsref:box-42",
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
        );
    });

    it("changes routing fingerprint when model catalog, grants, or pinned profile change", () => {
        const subsetBuiltIns = OFFERED_BUILTINS.filter((t) => ["view", "bash", "glob"].includes(t.name));
        const base = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: new Set(["view", "bash"]) },
            executorCapabilities: { tools: ["view", "bash", "glob"], builtInTools: subsetBuiltIns, mcpServers: [], supportsScripts: false },
        });
        const grantChanged = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: new Set(["view", "bash", "glob"]) },
            executorCapabilities: { tools: ["view", "bash", "glob"], builtInTools: subsetBuiltIns, mcpServers: [], supportsScripts: false },
        });
        const schemaChanged = buildToolsSandboxRoutingTable({
            binding: MANAGED_BINDING,
            workerBuiltInNames: OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: new Set(["view", "bash"]) },
            executorCapabilities: {
                tools: ["view", "bash", "glob"],
                builtInTools: subsetBuiltIns.map((t) => t.name === "bash"
                    ? { ...t, inputSchema: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } } }
                    : t),
                mcpServers: [],
                supportsScripts: false,
            },
        });
        assert.notEqual(base.fingerprint, grantChanged.fingerprint);
        assert.notEqual(base.fingerprint, schemaChanged.fingerprint);
    });
});
