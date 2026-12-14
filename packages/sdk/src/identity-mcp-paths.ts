/**
 * Which Run-as-me paths can reach a deployment MCP server. Pure: it reads a catalog and agent declarations the caller
 * supplies and applies the same rules the worker and session manager apply, so an application can test that every
 * server it serves to the "me" context is reachable, and see which guard blocks one that is not.
 *
 * Paths:
 *   root-generic  a Generic Run-as-me root: the server is in the base map (a base agent declares it, or it is a default
 *                 server a base agent inherits) and carries no allowedAgents (a Generic session has no bound agent).
 *   root-named    a Run-as-me root bound to a named agent the deployment allows as a Run-as-me root. None today: the
 *                 portal and server allow Run-as-me roots only for Generic sessions.
 *   child         a named agent spawned inside a Run-as-me tree: it inherits Run-as-me and keeps the servers it
 *                 declares that allowedAgents admits.
 *
 * Every path also needs "me" in identityContexts. Attachment with use_package depends on the live capability catalog
 * and is not counted.
 *
 * @module
 */

import { mcpAllowlistAdmits, type McpAllowlistAgent } from "./mcp-loader.js";

export type RunAsMePathKind = "root-generic" | "root-named" | "child";

export interface RunAsMePath {
    path: RunAsMePathKind;
    /** The agent the path runs as; absent for root-generic. */
    agent?: string;
}

export interface RunAsMeCatalogServer {
    identityContexts?: readonly string[];
    allowedAgents?: readonly string[];
    default?: boolean;
}

export interface RunAsMeAgent extends McpAllowlistAgent {
    mcpServers?: readonly string[];
    inheritDefaultMcpServers?: boolean;
    /** A base (default) agent: its declarations form the map every session starts from. */
    base?: boolean;
    /** A system agent never runs in a Run-as-me tree. */
    system?: boolean;
}

export interface RunAsMeSettings {
    /** Named agents allowed as Run-as-me roots. Empty today: Run-as-me roots are Generic-only. */
    namedRootAgents?: readonly string[];
}

export interface RunAsMeAdmission {
    server: string;
    paths: RunAsMePath[];
    /** Why each path is closed, for a failure message. */
    blocked: string[];
}

function agentLabel(agent: RunAsMeAgent): string {
    return agent.namespace ? `${agent.namespace}:${agent.name}` : agent.name;
}

export function runAsMeAdmittingPaths(
    server: string,
    catalog: Readonly<Record<string, RunAsMeCatalogServer>>,
    agents: readonly RunAsMeAgent[],
    settings: RunAsMeSettings = {},
): RunAsMeAdmission {
    const cfg = Object.hasOwn(catalog, server) ? catalog[server] : undefined;
    if (!cfg) return { server, paths: [], blocked: ["not in the deployment catalog"] };
    if (!(cfg.identityContexts ?? []).includes("me")) {
        return { server, paths: [], blocked: ['identityContexts has no "me", so no Run-as-me session keeps it'] };
    }
    const declares = (agent: RunAsMeAgent) => (agent.mcpServers ?? []).includes(server)
        || (cfg.default === true && agent.inheritDefaultMcpServers === true);
    const admits = (agent: RunAsMeAgent | null) => !cfg.allowedAgents || mcpAllowlistAdmits(cfg.allowedAgents, agent);
    const restriction = `allowedAgents [${(cfg.allowedAgents ?? []).join(", ")}]`;
    const paths: RunAsMePath[] = [];
    const blocked: string[] = [];

    const bases = agents.filter(agent => agent.base);
    if (!bases.some(declares)) blocked.push("root-generic: no base agent declares it or inherits it as a default server");
    else if (!admits(null)) blocked.push(`root-generic: ${restriction} admits no Generic session, which has no bound agent`);
    else paths.push({ path: "root-generic" });

    const named = agents.filter(agent => !agent.base && !agent.system);
    const rootNames = new Set(settings.namedRootAgents ?? []);
    if (rootNames.size === 0) blocked.push("root-named: Run-as-me roots are Generic-only (no named root agents allowed)");
    for (const agent of named.filter(a => rootNames.has(agentLabel(a)) || rootNames.has(a.name))) {
        if (!declares(agent)) blocked.push(`root-named: ${agentLabel(agent)} does not declare it`);
        else if (!admits(agent)) blocked.push(`root-named: ${restriction} does not admit ${agentLabel(agent)}`);
        else paths.push({ path: "root-named", agent: agentLabel(agent) });
    }

    const declaring = named.filter(declares);
    if (declaring.length === 0) blocked.push("child: no named agent declares it");
    for (const agent of declaring) {
        if (admits(agent)) paths.push({ path: "child", agent: agentLabel(agent) });
        else blocked.push(`child: ${restriction} does not admit ${agentLabel(agent)}`);
    }
    return { server, paths, blocked };
}
