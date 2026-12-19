import fs from "node:fs";
import path from "node:path";
import { declareMcpToolIdentities } from "pilotswarm-sdk";

/**
 * The bundled app's MCP method rows. PilotSwarm grants no MCP method by name: the app declares the methods of the servers
 * it ships. DeepWiki is a public server (no credential): its three read methods run as the caller ("inherit", no header
 * is sent) and are visible to every configured identity.
 */
export const BUNDLED_MCP_TOOL_IDENTITIES = Object.freeze({
    deepwiki: Object.freeze({ tools: Object.freeze({
        read_wiki_structure: Object.freeze({ runAs: "inherit" }),
        read_wiki_contents: Object.freeze({ runAs: "inherit" }),
        ask_question: Object.freeze({ runAs: "inherit" }),
    }) }),
});

/** The MCP server names the plugin directories define (their .mcp.json files). */
function definedServers(pluginDirs) {
    const names = new Set();
    for (const dir of pluginDirs ?? []) {
        const file = path.join(dir, ".mcp.json");
        if (!fs.existsSync(file)) continue;
        try { for (const name of Object.keys(JSON.parse(fs.readFileSync(file, "utf8")) ?? {})) names.add(name); } catch { /* the worker reports a bad file */ }
    }
    return names;
}

/**
 * Declare the bundled rows of each bundled server the plugin directories load, before the worker is created (the worker
 * validates the rows against its loaded catalog). A server the directories do not define gets no row.
 */
export function declareBundledMcpToolIdentities(pluginDirs, declare = declareMcpToolIdentities) {
    const loaded = definedServers(pluginDirs);
    const rows = Object.fromEntries(Object.entries(BUNDLED_MCP_TOOL_IDENTITIES).filter(([server]) => loaded.has(server)));
    if (Object.keys(rows).length) declare(rows);
    return Object.keys(rows);
}
