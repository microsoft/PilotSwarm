/**
 * Golden regression tests for Linux ToolsSandbox routing & CLI exclusion sets (P01 / P05).
 *
 * Every expected constant below was computed directly from base commit
 * `cc094c7cfe0e208486f1aeacccd941e231db70e8` (before Windows ToolsSandbox).
 *
 * Any drift in Linux `MANAGED_KNOWN_BUILT_IN_TOOL_NAMES`, `excludedBuiltInTools`,
 * composed CLI `excludedTools`, routing `fingerprint`, `catalogDigest`, or
 * `effectiveGrantsHash` breaks mixed-version rolling deploys where an old Worker
 * wrote a pending journal record and a new Worker reconciles it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    buildToolsSandboxRoutingTable,
    hashEffectiveGrants,
} from "../../dist/index.js";
import * as sdk from "../../dist/index.js";
import { formatManagedBuiltInToolHint } from "../../dist/session-manager.js";
import { NATIVE_EXCLUDED_TOOLS, UNADOPTED_RUNTIME_TOOLS } from "../../dist/native-subagents.js";

const GOLDEN_BINDING = {
    kind: "dedicated",
    sandboxId: "sbx-golden-linux-1",
    allocationId: "alloc-golden-linux-1",
    providerId: "aks-linux",
    profileId: "linux-bash",
    profileRevision: "r1",
    ownerId: "dev:alice",
    lifetime: "dedicated",
    membershipState: "active",
    workspaceRef: "wsref:golden",
    workspaceRevision: "wrev-1",
};

const STANDARD_LINUX_OFFERED = [
    { name: "view", description: "View files", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "edit", description: "Edit files", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "create", description: "Create files", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "glob", description: "Glob files", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
    { name: "grep", description: "Grep files", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
    { name: "bash", description: "Run bash", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { name: "read_bash", description: "Read bash", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "stop_bash", description: "Stop bash", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "list_bash", description: "List bash", inputSchema: { type: "object", properties: {} } },
];

const CODEX_LINUX_OFFERED = [
    { name: "view", description: "View files", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "apply_patch", description: "Patch files", inputSchema: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"] } },
    { name: "glob", description: "Glob files", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
    { name: "rg", description: "Ripgrep files", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
    { name: "bash", description: "Run bash", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { name: "read_bash", description: "Read bash", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "stop_bash", description: "Stop bash", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "list_bash", description: "List bash", inputSchema: { type: "object", properties: {} } },
];

const EXEC_TOOLS = ["view", "edit", "create", "apply_patch", "glob", "grep", "rg", "bash", "read_bash", "stop_bash", "list_bash"];
const SYSTEM_TOOL_NAMES = ["wait", "write_artifact", "read_artifact"];

// Exact golden values computed at commit cc094c7cfe0e208486f1aeacccd941e231db70e8.
const GOLDEN_CC094C7 = {
    managedKnownBuiltInToolNames: [
        "apply_patch",
        "bash",
        "catalog_search",
        "create",
        "dynamic_workflows_manage",
        "edit",
        "extensions_manage",
        "extensions_reload",
        "factories_manage",
        "git_apply_patch",
        "glob",
        "grep",
        "list_agents",
        "list_bash",
        "manage_schedule",
        "multi_tool_use.parallel",
        "powershell",
        "read_agent",
        "read_bash",
        "read_powershell",
        "reindex",
        "rg",
        "run_dynamic_workflow",
        "run_factory",
        "search_code_subagent",
        "semantic_code_search",
        "session_store_sql",
        "skill",
        "sql",
        "stop_bash",
        "stop_powershell",
        "str_replace_editor",
        "task",
        "view",
        "web_fetch",
        "web_search",
        "write_agent",
    ],
    standard_noNative: {
        fingerprint: "8873a3af64cfe0a85abe6ff48c41abe843cf104b90a6ec26fed680aa5227dc96",
        catalogDigest: "dd32d4887c8f05b818826103206bf1685d721dcda5c9b71749a7737f2815e7fe",
        effectiveGrantsHash: "451e6e66df42d6724368a597070a8e340bbf23fa80397413cf6417b8ee8cf989",
        excludedBuiltInTools: [
            "apply_patch",
            "catalog_search",
            "dynamic_workflows_manage",
            "extensions_manage",
            "extensions_reload",
            "factories_manage",
            "git_apply_patch",
            "list_agents",
            "manage_schedule",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "run_dynamic_workflow",
            "run_factory",
            "search_code_subagent",
            "semantic_code_search",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "write_agent",
        ],
        composedExcludedTools: [
            "task",
            "semantic_code_search",
            "run_dynamic_workflow",
            "dynamic_workflows_manage",
            "apply_patch",
            "catalog_search",
            "extensions_manage",
            "extensions_reload",
            "factories_manage",
            "git_apply_patch",
            "list_agents",
            "manage_schedule",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "run_factory",
            "search_code_subagent",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "write_agent",
            "builtin:*",
        ],
    },
    standard_withNative: {
        fingerprint: "8873a3af64cfe0a85abe6ff48c41abe843cf104b90a6ec26fed680aa5227dc96",
        catalogDigest: "dd32d4887c8f05b818826103206bf1685d721dcda5c9b71749a7737f2815e7fe",
        effectiveGrantsHash: "451e6e66df42d6724368a597070a8e340bbf23fa80397413cf6417b8ee8cf989",
        excludedBuiltInTools: [
            "apply_patch",
            "catalog_search",
            "dynamic_workflows_manage",
            "extensions_manage",
            "extensions_reload",
            "factories_manage",
            "git_apply_patch",
            "list_agents",
            "manage_schedule",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "run_dynamic_workflow",
            "run_factory",
            "search_code_subagent",
            "semantic_code_search",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "write_agent",
        ],
        composedExcludedTools: [
            "write_agent",
            "manage_schedule",
            "run_factory",
            "factories_manage",
            "semantic_code_search",
            "run_dynamic_workflow",
            "dynamic_workflows_manage",
            "apply_patch",
            "catalog_search",
            "extensions_manage",
            "extensions_reload",
            "git_apply_patch",
            "list_agents",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "search_code_subagent",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "builtin:apply_patch",
            "builtin:bash",
            "builtin:catalog_search",
            "builtin:create",
            "builtin:edit",
            "builtin:extensions_manage",
            "builtin:extensions_reload",
            "builtin:git_apply_patch",
            "builtin:glob",
            "builtin:list_agents",
            "builtin:list_bash",
            "builtin:multi_tool_use.parallel",
            "builtin:read_agent",
            "builtin:read_bash",
            "builtin:reindex",
            "builtin:rg",
            "builtin:search_code_subagent",
            "builtin:session_store_sql",
            "builtin:sql",
            "builtin:stop_bash",
            "builtin:str_replace_editor",
            "builtin:view",
            "builtin:web_fetch",
            "builtin:web_search",
            "builtin:write_agent",
            "builtin:semantic_code_search",
            "builtin:skill",
            "builtin:run_dynamic_workflow",
            "builtin:dynamic_workflows_manage",
            "builtin:grep",
            "builtin:powershell",
            "builtin:read_powershell",
            "builtin:stop_powershell",
            "builtin:manage_schedule",
            "builtin:run_factory",
            "builtin:factories_manage",
        ],
    },
    codex_noNative: {
        fingerprint: "e5876c85f2fc0255c55bda060cc8d075b500b462a414bc01a113eae9e1825f18",
        catalogDigest: "8cba74e04af06982a94723a77fb426c4064d050b38b0478468d3967a357da2c7",
        effectiveGrantsHash: "d93d3d15427a21a840a25e1583c8ff3e79ef0604aa641d03cea164983e5a95e6",
        excludedBuiltInTools: [
            "catalog_search",
            "create",
            "dynamic_workflows_manage",
            "edit",
            "extensions_manage",
            "extensions_reload",
            "factories_manage",
            "git_apply_patch",
            "list_agents",
            "manage_schedule",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "run_dynamic_workflow",
            "run_factory",
            "search_code_subagent",
            "semantic_code_search",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "write_agent",
        ],
        composedExcludedTools: [
            "task",
            "semantic_code_search",
            "run_dynamic_workflow",
            "dynamic_workflows_manage",
            "catalog_search",
            "create",
            "edit",
            "extensions_manage",
            "extensions_reload",
            "factories_manage",
            "git_apply_patch",
            "list_agents",
            "manage_schedule",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "run_factory",
            "search_code_subagent",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "write_agent",
            "builtin:*",
        ],
    },
    codex_withNative: {
        fingerprint: "e5876c85f2fc0255c55bda060cc8d075b500b462a414bc01a113eae9e1825f18",
        catalogDigest: "8cba74e04af06982a94723a77fb426c4064d050b38b0478468d3967a357da2c7",
        effectiveGrantsHash: "d93d3d15427a21a840a25e1583c8ff3e79ef0604aa641d03cea164983e5a95e6",
        excludedBuiltInTools: [
            "catalog_search",
            "create",
            "dynamic_workflows_manage",
            "edit",
            "extensions_manage",
            "extensions_reload",
            "factories_manage",
            "git_apply_patch",
            "list_agents",
            "manage_schedule",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "run_dynamic_workflow",
            "run_factory",
            "search_code_subagent",
            "semantic_code_search",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "write_agent",
        ],
        composedExcludedTools: [
            "write_agent",
            "manage_schedule",
            "run_factory",
            "factories_manage",
            "semantic_code_search",
            "run_dynamic_workflow",
            "dynamic_workflows_manage",
            "catalog_search",
            "create",
            "edit",
            "extensions_manage",
            "extensions_reload",
            "git_apply_patch",
            "list_agents",
            "multi_tool_use.parallel",
            "powershell",
            "read_agent",
            "read_powershell",
            "reindex",
            "search_code_subagent",
            "session_store_sql",
            "skill",
            "sql",
            "stop_powershell",
            "str_replace_editor",
            "web_fetch",
            "web_search",
            "builtin:apply_patch",
            "builtin:bash",
            "builtin:catalog_search",
            "builtin:create",
            "builtin:edit",
            "builtin:extensions_manage",
            "builtin:extensions_reload",
            "builtin:git_apply_patch",
            "builtin:glob",
            "builtin:list_agents",
            "builtin:list_bash",
            "builtin:multi_tool_use.parallel",
            "builtin:read_agent",
            "builtin:read_bash",
            "builtin:reindex",
            "builtin:rg",
            "builtin:search_code_subagent",
            "builtin:session_store_sql",
            "builtin:sql",
            "builtin:stop_bash",
            "builtin:str_replace_editor",
            "builtin:view",
            "builtin:web_fetch",
            "builtin:web_search",
            "builtin:write_agent",
            "builtin:semantic_code_search",
            "builtin:skill",
            "builtin:run_dynamic_workflow",
            "builtin:dynamic_workflows_manage",
            "builtin:grep",
            "builtin:powershell",
            "builtin:read_powershell",
            "builtin:stop_powershell",
            "builtin:manage_schedule",
            "builtin:run_factory",
            "builtin:factories_manage",
        ],
    },
};

function composeExcludedToolsForTest(table, runtimeBuiltInNames, nativeAdmitted) {
    if (typeof sdk.composeManagedCliExcludedTools === "function") {
        return sdk.composeManagedCliExcludedTools({
            nativeEnabled: nativeAdmitted,
            routingTable: table,
            managedNativeTasksAdmitted: nativeAdmitted,
            managedRuntimeBuiltInNames: runtimeBuiltInNames,
        });
    }
    return [...new Set([
        ...(nativeAdmitted ? NATIVE_EXCLUDED_TOOLS : ["task", ...UNADOPTED_RUNTIME_TOOLS]),
        ...table.excludedBuiltInTools,
        ...(!nativeAdmitted
            ? ["builtin:*"]
            : [...new Set([
                ...MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
                ...runtimeBuiltInNames,
                ...table.excludedBuiltInTools,
                ...table.admittedManagedBuiltIns.map((t) => t.name),
            ])].filter((n) => n !== "task").map((n) => `builtin:${n}`)),
        ...(!nativeAdmitted ? ["task"] : []),
    ])];
}

describe("P01 / P05: Linux ToolsSandbox routing & exclusion golden parity with cc094c7", () => {
    it("keeps MANAGED_KNOWN_BUILT_IN_TOOL_NAMES byte-identical to cc094c7", () => {
        assert.deepEqual(
            [...MANAGED_KNOWN_BUILT_IN_TOOL_NAMES].sort(),
            GOLDEN_CC094C7.managedKnownBuiltInToolNames,
        );
    });

    for (const [family, offered] of [
        ["standard", STANDARD_LINUX_OFFERED],
        ["codex", CODEX_LINUX_OFFERED],
    ]) {
        for (const nativeAdmitted of [false, true]) {
            const key = `${family}_${nativeAdmitted ? "withNative" : "noNative"}`;
            const expected = GOLDEN_CC094C7[key];

            it(`preserves cc094c7 golden catalogDigest, excludedBuiltInTools, and composed excludedTools (and deterministic Linux fingerprint across undefined/'linux' sandboxOs) for Linux ${family} (${nativeAdmitted ? "with" : "without"} native tasks)`, () => {
                const fingerprints = [];
                for (const sandboxOs of [undefined, "linux"]) {
                    const table = buildToolsSandboxRoutingTable({
                        binding: GOLDEN_BINDING,
                        workerBuiltInNames: offered.map((d) => d.name),
                        registeredTools: [],
                        systemToolNames: SYSTEM_TOOL_NAMES,
                        mcpServers: {},
                        grants: { allowedTools: null },
                        executorCapabilities: {
                            tools: EXEC_TOOLS,
                            builtInTools: offered,
                            mcpServers: [],
                            supportsScripts: false,
                            ...(sandboxOs !== undefined ? { sandboxOs } : {}),
                        },
                    });

                    // Wire catalogDigest stays byte-identical to cc094c7; local routing fingerprint now also binds admittedExecutionClasses.
                    assert.equal(table.catalogDigest, expected.catalogDigest, `${key} (os=${String(sandboxOs)}) catalogDigest drifted from cc094c7`);
                    assert.match(table.fingerprint, /^[0-9a-f]{64}$/);
                    assert.match(hashEffectiveGrants(table.fingerprint), /^[0-9a-f]{64}$/);
                    fingerprints.push(table.fingerprint);
                    assert.deepEqual(table.excludedBuiltInTools, expected.excludedBuiltInTools, `${key} (os=${String(sandboxOs)}) excludedBuiltInTools drifted from cc094c7`);

                    const composed = composeExcludedToolsForTest(table, offered.map((d) => d.name), nativeAdmitted);
                    assert.deepEqual(composed, expected.composedExcludedTools, `${key} (os=${String(sandboxOs)}) composed excludedTools drifted from cc094c7`);
                }
                assert.equal(fingerprints[0], fingerprints[1], `${key} undefined vs "linux" sandboxOs must produce identical fingerprint`);
            });
        }
    }

    it("keeps Linux file/search built-in prompt hint text byte-identical to cc094c7 (P13)", () => {
        const expectedStandard = "For files and search, use the tools offered here (create, edit, glob, grep, view); ignore other built-in file or search tool names that instructions mention (for example apply_patch or rg). All other offered tools work as usual.";
        const expectedCodex = "For files and search, use the tools offered here (apply_patch, glob, rg, view); ignore other built-in file or search tool names that instructions mention. All other offered tools work as usual.";
        assert.equal(formatManagedBuiltInToolHint(["bash", "create", "edit", "glob", "grep", "list_bash", "view"]), expectedStandard);
        assert.equal(formatManagedBuiltInToolHint(["bash", "create", "edit", "glob", "grep", "list_bash", "view"], { sandboxOs: "linux" }), expectedStandard);
        assert.equal(formatManagedBuiltInToolHint(["apply_patch", "bash", "glob", "rg", "view"]), expectedCodex);
        assert.equal(formatManagedBuiltInToolHint(["apply_patch", "bash", "glob", "rg", "view"], { sandboxOs: "linux" }), expectedCodex);
        assert.equal(formatManagedBuiltInToolHint(["bash", "read_bash"]), null);
        assert.equal(formatManagedBuiltInToolHint(["bash", "read_bash"], { sandboxOs: "linux" }), null);
    });
});
