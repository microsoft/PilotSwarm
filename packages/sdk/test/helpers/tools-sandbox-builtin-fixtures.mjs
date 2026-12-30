/**
 * Test-only built-in tool descriptor fixtures for PR-added ToolsSandbox tests.
 * Under provider-owned tool discovery, PilotSwarm SDK exports no Worker-schema
 * helper; providers (including test fixtures) own their built-in tool schemas.
 */
import crypto from "node:crypto";
import { canonicalizeJsonRfc8785 } from "../../dist/index.js";

const COMMON_FILE_FIXTURES = Object.freeze([
    {
        name: "view",
        description: "Read a file or directory.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    {
        name: "glob",
        description: "Match files by glob pattern.",
        inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
    },
]);

const STANDARD_EDIT_SEARCH_FIXTURES = Object.freeze([
    {
        name: "edit",
        description: "Edit an existing file.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    {
        name: "create",
        description: "Create a new file.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    {
        name: "grep",
        description: "Search file contents.",
        inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
    },
]);

const CODEX_EDIT_SEARCH_FIXTURES = Object.freeze([
    {
        name: "apply_patch",
        // As the CLI lists it: the input is bare text, so there are no fields.
        description: "Use the `apply_patch` tool to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "rg",
        description: "Search file contents with ripgrep.",
        inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
    },
]);

const LINUX_SHELL_FIXTURES = Object.freeze([
    {
        name: "bash",
        description: "Run a bash shell command.",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    {
        name: "read_bash",
        description: "Read output from a bash shell.",
        inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] },
    },
    {
        name: "stop_bash",
        description: "Stop a running bash shell.",
        inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] },
    },
    {
        name: "list_bash",
        description: "List active bash shells.",
        inputSchema: { type: "object", properties: {} },
    },
]);

export const STANDARD_LINUX_BUILTIN_FIXTURES = Object.freeze([
    ...COMMON_FILE_FIXTURES,
    ...STANDARD_EDIT_SEARCH_FIXTURES,
    ...LINUX_SHELL_FIXTURES,
]);

export const CODEX_LINUX_BUILTIN_FIXTURES = Object.freeze([
    ...COMMON_FILE_FIXTURES,
    ...CODEX_EDIT_SEARCH_FIXTURES,
    ...LINUX_SHELL_FIXTURES,
]);

export const WINDOWS_FILE_STANDARD_FIXTURES = Object.freeze([
    ...COMMON_FILE_FIXTURES,
    ...STANDARD_EDIT_SEARCH_FIXTURES,
]);

export const WINDOWS_FILE_CODEX_FIXTURES = Object.freeze([
    ...COMMON_FILE_FIXTURES,
    ...CODEX_EDIT_SEARCH_FIXTURES,
]);

export function selectFixtureBuiltIns(allowedNames, toolFamily = "standard", extra = []) {
    const allowed = new Set(allowedNames);
    const base = toolFamily === "codex" ? CODEX_LINUX_BUILTIN_FIXTURES : STANDARD_LINUX_BUILTIN_FIXTURES;
    const byName = new Map();
    for (const d of base) {
        if (allowed.has(d.name)) byName.set(d.name, d);
    }
    for (const d of extra) {
        if (d && typeof d.name === "string" && allowed.has(d.name)) byName.set(d.name, d);
    }
    return [...byName.values()];
}

export function computeFixtureFamiliesDigest(standardTools, codexTools) {
    const norm = (list) => [...list]
        .map((d) => ({
            name: d.name,
            description: typeof d.description === "string" ? d.description : null,
            inputSchema: d.inputSchema ?? d.parameters ?? { type: "object", properties: {} },
            executionClass: d.executionClass ?? null,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return crypto
        .createHash("sha256")
        .update(canonicalizeJsonRfc8785({ standard: norm(standardTools), codex: norm(codexTools) }), "utf8")
        .digest("hex");
}

export function buildFixtureExecutorCapabilities({
    tools,
    toolFamily,
    extraBuiltIns = [],
    sandboxOs = "linux",
    mcpServers = [],
    supportsScripts = false,
}) {
    const toolList = [...new Set(tools)];
    const standardBuiltIns = selectFixtureBuiltIns(toolList, "standard", extraBuiltIns);
    const codexBuiltIns = selectFixtureBuiltIns(toolList, "codex", extraBuiltIns);
    const builtInToolsDigest = computeFixtureFamiliesDigest(standardBuiltIns, codexBuiltIns);
    return {
        tools: toolList,
        ...(toolFamily ? { builtInTools: toolFamily === "codex" ? codexBuiltIns : standardBuiltIns } : {}),
        builtInToolsDigest,
        sandboxOs,
        mcpServers,
        supportsScripts,
    };
}
