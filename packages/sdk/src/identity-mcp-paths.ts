/**
 * Which owner-bound paths can reach a deployment MCP server for one exact identity. It reads a catalog and agent
 * declarations the caller supplies and applies the same rules the worker and session manager apply, so an application
 * can test that every server it serves to that identity is reachable, and see which guard blocks one that is not.
 *
 * Paths:
 *   root-generic  a Generic owner-bound root: the server is in the base map (a base agent declares it, or it is a default
 *                 server a base agent inherits) and carries no allowedAgents (a Generic session has no bound agent).
 *   root-named    an owner-bound root bound to a named agent that may run as you (runAsMeEligibility).
 *   child         the same agent spawned inside an owner-bound tree: it inherits owner-bound identities and passes the same check.
 * A named path also needs the agent to declare the server and allowedAgents to admit it.
 *
 * Every path also needs a method of the server that is visible to the exact identity (the registered rows). Attachment with use_package depends on the live
 * capability catalog and is not counted.
 *
 * @module
 */

import { mcpServerServes } from "./identity-registry.js";
import { mcpAllowlistAdmits, type McpAllowlistAgent } from "./mcp-loader.js";

export type RunAsMePathKind = "root-generic" | "root-named" | "child";

export interface RunAsMePath {
    path: RunAsMePathKind;
    /** The agent the path runs as; absent for root-generic. */
    agent?: string;
}

export interface RunAsMeCatalogServer {
    allowedAgents?: readonly string[];
    default?: boolean;
}

export interface RunAsMeAgent extends McpAllowlistAgent {
    mcpServers?: readonly string[];
    inheritDefaultMcpServers?: boolean;
    /** A base (default) agent: its declarations form the map every session starts from. */
    base?: boolean;
    /** A system agent never runs in an owner-bound tree. */
    system?: boolean;
    /** Whether the agent may run as you (from runAsMeEligibility). Absent or false: it may not. */
    eligible?: boolean;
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
    identityId: string,
): RunAsMeAdmission {
    const cfg = Object.hasOwn(catalog, server) ? catalog[server] : undefined;
    if (!cfg) return { server, paths: [], blocked: ["not in the deployment catalog"] };
    if (typeof identityId !== "string" || !mcpServerServes(server, identityId)) {
        return { server, paths: [], blocked: [`no method of it is visible to ${JSON.stringify(identityId)}, so no session bound to it keeps it`] };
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

    const declaring = agents.filter(agent => !agent.base && !agent.system && declares(agent));
    if (declaring.length === 0) blocked.push("root-named, child: no named agent declares it");
    for (const agent of declaring) {
        if (!admits(agent)) blocked.push(`root-named, child: ${restriction} does not admit ${agentLabel(agent)}`);
        else if (agent.eligible !== true) blocked.push(`root-named, child: ${agentLabel(agent)} cannot run with this identity`);
        else paths.push({ path: "root-named", agent: agentLabel(agent) }, { path: "child", agent: agentLabel(agent) });
    }
    return { server, paths, blocked };
}
