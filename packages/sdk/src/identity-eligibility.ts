/**
 * Whether an agent may run as you (a Run-as-me session bound to it). An agent is eligible only if every tool and MCP
 * server it declares is supported as you; the blockers name each one that is not, with the reason. Generic (no agent)
 * is always eligible, and an agent with no tool list declares no tools: like Generic, its offered tools are filtered
 * per call at run time.
 *
 * "Supported as you" has one replaceable source (RunAsMeSupportSource). The static source answers from the identity
 * tool route (the route the Run-as-me guard applies to every call) and the deployment MCP catalog (identityContexts,
 * allowedAgents, credentialTarget). A later source can answer from the user's own permissions without changing callers.
 *
 * Pure: no I/O. The tool classes come from identity-tool-policy (the worker registers its delegated and stamp tools).
 *
 * @module
 */

import { IDENTITY_DENIED_TOOLS, identityToolRoute, type IdentityToolFlags, type IdentityToolPolicyContext } from "./identity-tool-policy.js";
import { mcpAllowlistAdmits, type McpAllowlistAgent } from "./mcp-loader.js";

export interface RunAsMeAgentDef extends McpAllowlistAgent {
    /** The agent's declared tools; absent or null means none declared. */
    tools?: readonly string[] | null;
    mcpServers?: readonly string[] | null;
    inheritDefaultMcpServers?: boolean;
}

export interface RunAsMeCatalogEntry {
    identityContexts?: readonly string[];
    allowedAgents?: readonly string[];
    credentialTarget?: string;
    default?: boolean;
}

export interface RunAsMeEligibilityFlags extends IdentityToolFlags {
    /** The worker can run a user-token MCP server (the identity relay is available). */
    relay: boolean;
}

export type RunAsMeSupport = { ok: true } | { ok: false; reason: string };

/** The one place that answers whether a tool or MCP server is supported as you, for an agent. */
export interface RunAsMeSupportSource {
    tool(name: string, agent: RunAsMeAgentDef): RunAsMeSupport;
    mcp(server: string, agent: RunAsMeAgentDef): RunAsMeSupport;
}

export interface RunAsMeBlocker {
    kind: "tool" | "mcp";
    name: string;
    reason: string;
}

export interface RunAsMeEligibility {
    eligible: boolean;
    blockers: RunAsMeBlocker[];
    /** Declared names that never reach a session (an MCP server missing from the catalog). Not blockers. */
    warnings: string[];
}

export interface RunAsMeEligibilityOptions {
    catalog: Readonly<Record<string, RunAsMeCatalogEntry>>;
    flags: RunAsMeEligibilityFlags;
    context?: Exclude<IdentityToolPolicyContext, "script-step">;
    /** Replaces the static answer (for example with the user's own permissions). */
    source?: RunAsMeSupportSource;
}

const OK: RunAsMeSupport = { ok: true };

/** Today's answer: the identity tool route and the deployment MCP catalog. */
export function staticRunAsMeSupport(opts: Omit<RunAsMeEligibilityOptions, "source">): RunAsMeSupportSource {
    const context = opts.context ?? "root";
    return {
        tool(name) {
            const route = identityToolRoute(name, context, opts.flags);
            switch (route) {
                case "run": return OK;
                case "delegated": return opts.flags.delegatedApp ? OK : { ok: false, reason: "acts as you, but user tokens are off on this deployment" };
                case "refuse-denied": return { ok: false, reason: `not available as you: ${IDENTITY_DENIED_TOOLS[name.replace(/^custom:/, "")]}` };
                case "refuse-stamp": return { ok: false, reason: "uses the cluster identity" };
                case "refuse-flag-facts": return { ok: false, reason: "the fact store is off as you" };
                case "refuse-flag-canvas": return { ok: false, reason: "canvases are off as you on this deployment" };
                case "refuse-flag-workflows": return { ok: false, reason: "Workflows are off as you on this deployment" };
                default: return { ok: false, reason: "not supported as you" };
            }
        },
        mcp(server, agent) {
            const cfg = opts.catalog[server];
            if (!(cfg?.identityContexts ?? []).includes("me")) return { ok: false, reason: "serves the cluster identity only" };
            if (cfg!.allowedAgents && !mcpAllowlistAdmits(cfg!.allowedAgents, agent)) return { ok: false, reason: "restricted to other agents" };
            if (cfg!.credentialTarget && !opts.flags.relay) return { ok: false, reason: "needs user tokens, which are off on this deployment" };
            return OK;
        },
    };
}

/** Eligibility of `agent` (null: Generic) to run as you. */
export function runAsMeEligibility(agent: RunAsMeAgentDef | null, opts: RunAsMeEligibilityOptions): RunAsMeEligibility {
    if (!agent) return { eligible: true, blockers: [], warnings: [] };
    const source = opts.source ?? staticRunAsMeSupport(opts);
    const blockers: RunAsMeBlocker[] = [];
    const warnings: string[] = [];
    for (const name of new Set(agent.tools ?? [])) {
        if (typeof name !== "string" || !name) continue;
        const answer = source.tool(name, agent);
        if (!answer.ok) blockers.push({ kind: "tool", name, reason: answer.reason });
    }
    const servers = new Set<string>((agent.mcpServers ?? []).filter((s): s is string => typeof s === "string" && s.length > 0));
    if (agent.inheritDefaultMcpServers === true) {
        for (const [name, cfg] of Object.entries(opts.catalog)) if (cfg?.default === true) servers.add(name);
    }
    for (const server of servers) {
        if (!Object.hasOwn(opts.catalog, server)) { warnings.push(`MCP server ${server} is not in the deployment catalog`); continue; }
        const answer = source.mcp(server, agent);
        if (!answer.ok) blockers.push({ kind: "mcp", name: server, reason: answer.reason });
    }
    return { eligible: blockers.length === 0, blockers, warnings };
}

/** One line for a picker row or a refusal: the first `limit` blockers, then a count of the rest. */
export function runAsMeBlockerSummary(blockers: readonly RunAsMeBlocker[], limit = 3): string {
    const shown = blockers.slice(0, limit).map(b => `${b.name} (${b.reason})`);
    const more = blockers.length - shown.length;
    return `Off as you: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}
