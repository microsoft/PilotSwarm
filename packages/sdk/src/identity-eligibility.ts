/**
 * Whether an agent may run as you (an owner-bound session bound to it). An agent is eligible only if every tool and MCP
 * server it declares is supported as you; the blockers name each one that is not, with the reason. Generic (no agent)
 * is always eligible, and an agent with no tool list declares no tools: like Generic, its offered tools are filtered
 * per call at run time.
 *
 * "Supported as you" has one replaceable source (RunAsMeSupportSource). The static source answers from the identity
 * tool route (the route the owner-bound guard applies to every call) and the deployment MCP catalog (identityContexts,
 * allowedAgents, credentialTarget). A later source can answer from the user's own permissions without changing callers.
 *
 * Pure: no I/O. The tool classes come from identity-tool-policy (the worker registers its delegated and stamp tools).
 *
 * @module
 */

import { IDENTITY_DENIED_TOOLS, identityToolRoute, type IdentityToolFlags, type IdentityToolPolicyContext } from "./identity-tool-policy.js";
import { createHash } from "node:crypto";
import { mcpAllowlistAdmits, type McpAllowlistAgent } from "./mcp-loader.js";
import { identityRegistry } from "./identity-registry.js";

export interface RunAsMeAgentDef extends McpAllowlistAgent {
    /** The agent's declared tools; absent or null means none declared. */
    tools?: readonly string[] | null;
    mcpServers?: readonly string[] | null;
    inheritDefaultMcpServers?: boolean;
    /**
     * The MCP servers this exact copy resolves at run time (deployment servers it is admitted to, and the servers its
     * own package ships). A resolved server the deployment catalog does not hold never runs as you, so it blocks.
     */
    resolvedMcpServers?: readonly string[] | null;
}

export interface RunAsMeCatalogEntry {
    /** The exact registered identity ids the server serves (absent: none of the judged identities). */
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

export interface RunAsMeToolContext {
    agent: RunAsMeAgentDef;
    context: Exclude<IdentityToolPolicyContext, "script-step">;
}

/**
 * The one place that answers whether a tool or MCP server is supported as you, for an agent. Callers inject it;
 * staticRunAsMeSupport is the default.
 */
export interface RunAsMeSupportSource {
    toolSupported(name: string, ctx: RunAsMeToolContext): RunAsMeSupport;
    mcpSupported(server: string, agent: RunAsMeAgentDef): RunAsMeSupport;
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
    /**
     * The exact identities the answer is for: an MCP server is supported only when it serves every one of them. Absent:
     * the registry's owner-token-broker identities (the identities owner-bound sessions bind). Per target: commit 7.
     */
    identityIds?: readonly string[];
    /** Replaces the static answer (for example with the user's own permissions). */
    source?: RunAsMeSupportSource;
    /**
     * 3a-2: judge for this exact identity (its frozen legacy set, or its rows when declared). Absent: today's class route,
     * the most restrictive answer, as the worker-wide snapshot uses.
     */
    callerIdentityId?: string | null;
}

const OK: RunAsMeSupport = { ok: true };

/** The registry's owner-token-broker identities (the set runAsMeRegistered reads); [] when the registry cannot be read. */
export function ownerBoundIdentityIds(): string[] {
    try {
        const registry = identityRegistry();
        return registry.ids().filter((id) => registry.get(id)?.providerKind === "owner-token-broker");
    } catch { return []; }
}

/** Today's answer: the identity tool route and the deployment MCP catalog. */
export function staticRunAsMeSupport(opts: Omit<RunAsMeEligibilityOptions, "source">): RunAsMeSupportSource {
    return {
        toolSupported(name, ctx) {
            const route = identityToolRoute(name, ctx.context, opts.flags, opts.callerIdentityId);
            switch (route) {
                case "run": return OK;
                case "delegated": return opts.flags.delegatedApp ? OK : { ok: false, reason: "uses your sign-in, but user tokens are off on this deployment" };
                case "refuse-denied": return { ok: false, reason: `not available with this identity: ${IDENTITY_DENIED_TOOLS[name.replace(/^custom:/, "")]}` };
                case "refuse-stamp": return { ok: false, reason: "uses the deployment's own credentials" };
                case "refuse-flag-facts": return { ok: false, reason: "the fact store is off for this identity" };
                case "refuse-flag-canvas-kv": return { ok: false, reason: "canvas KV is off for this identity on this deployment" };
                case "refuse-flag-canvas-apps": return { ok: false, reason: "canvas apps are off for this identity on this deployment" };
                case "refuse-flag-canvas": return { ok: false, reason: "canvases are off for this identity on this deployment" };
                case "refuse-flag-workflows": return { ok: false, reason: "Workflows are off for this identity on this deployment" };
                default: return { ok: false, reason: "not supported with this identity" };
            }
        },
        mcpSupported(server, agent) {
            const cfg = opts.catalog[server];
            const judged = opts.identityIds ?? ownerBoundIdentityIds();
            const members = cfg?.identityContexts ?? [];
            if (judged.length === 0 || !judged.every((id) => members.includes(id))) return { ok: false, reason: "does not serve this identity" };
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
    const ctx: RunAsMeToolContext = { agent, context: opts.context ?? "root" };
    const blockers: RunAsMeBlocker[] = [];
    const warnings: string[] = [];
    for (const name of new Set(agent.tools ?? [])) {
        if (typeof name !== "string" || !name) continue;
        const answer = source.toolSupported(name, ctx);
        if (!answer.ok) blockers.push({ kind: "tool", name, reason: answer.reason });
    }
    const named = (list: readonly string[] | null | undefined) => (list ?? []).filter((s): s is string => typeof s === "string" && s.length > 0);
    const resolved = new Set(named(agent.resolvedMcpServers));
    const servers = new Set<string>([...named(agent.mcpServers), ...resolved]);
    if (agent.inheritDefaultMcpServers === true) {
        for (const [name, cfg] of Object.entries(opts.catalog)) if (cfg?.default === true) servers.add(name);
    }
    for (const server of servers) {
        if (!Object.hasOwn(opts.catalog, server)) {
            if (resolved.has(server)) blockers.push({ kind: "mcp", name: server, reason: "a package server, which never runs with this identity" });
            else warnings.push(`MCP server ${server} is not in the deployment catalog`);
            continue;
        }
        const answer = source.mcpSupported(server, agent);
        if (!answer.ok) blockers.push({ kind: "mcp", name: server, reason: answer.reason });
    }
    return { eligible: blockers.length === 0, blockers, warnings };
}

/** One line for a picker row or a refusal: the first `limit` blockers, then a count of the rest. */
export function runAsMeBlockerSummary(blockers: readonly RunAsMeBlocker[], limit = 3): string {
    const shown = blockers.slice(0, limit).map(b => `${b.name} (${b.reason})`);
    const more = blockers.length - shown.length;
    return `Off for this identity: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

export const RUN_AS_ME_SNAPSHOT_SCHEMA = 2;

/**
 * A worker advertises this in its registry info when it runs the agent check of owner-bound sessions (bind and spawn).
 * 1: with the combined answer of all owner-bound identities. 2: with the session's exact identity.
 */
export const RUN_AS_ME_WORKER_CHECK = 2;
const FIRST_WORKER_CHECK = 1;

export interface RunAsMeAgentEligibility {
    eligible: boolean;
    unsupported: RunAsMeBlocker[];
}

/**
 * One worker's view of every named agent copy's eligibility, written as a whole document so a reader never mixes two
 * catalogs. The last writer wins; each worker re-checks when it binds an agent.
 */
export interface RunAsMeEligibilitySnapshot {
    schema: typeof RUN_AS_ME_SNAPSHOT_SCHEMA;
    catalogHash: string;
    workerVersion: string;
    computedAt: string;
    /** By copy key (runAsMeCopyKey): eligible under every owner-bound identity. For readers that do not name one. */
    agents: Record<string, RunAsMeAgentEligibility>;
    /** By owner-bound identity id, then copy key: that exact identity's own answer. Absent from an older worker. */
    identities?: Record<string, Record<string, RunAsMeAgentEligibility>>;
}

/** The stable identity of one agent copy: its package and name, or the deployment and name. */
export function runAsMeCopyKey(agent: { name: string; packageId?: string | null }): string {
    return agent.packageId ? `package:${agent.packageId}:${agent.name}` : `deployment:${agent.name}`;
}

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value as object).sort().map(k => [k, canonical((value as any)[k])]));
    }
    return value;
}

/**
 * One entry per copy of `agents`. Two deployment copies of one name (two namespaces) share a key and
 * are eligible only if both are; package copies never share a key with anything else.
 */
function eligibilityByCopy(agents: readonly RunAsMeAgentDef[], opts: RunAsMeEligibilityOptions): Record<string, RunAsMeAgentEligibility> {
    const out: Record<string, RunAsMeAgentEligibility> = {};
    for (const agent of agents) {
        if (!agent?.name) continue;
        const key = runAsMeCopyKey(agent);
        const result = runAsMeEligibility(agent, opts);
        const prev = Object.hasOwn(out, key) ? out[key] : undefined;
        const unsupported = [...(prev?.unsupported ?? [])];
        for (const b of result.blockers) {
            if (!unsupported.some(u => u.kind === b.kind && u.name === b.name)) unsupported.push(b);
        }
        out[key] = { eligible: (prev ? prev.eligible : true) && result.eligible, unsupported };
    }
    return out;
}

/** The snapshot for `agents`: the combined answer (`opts`), and each owner-bound identity's own (`perIdentity`). */
export function buildRunAsMeEligibilitySnapshot(
    agents: readonly RunAsMeAgentDef[],
    opts: RunAsMeEligibilityOptions,
    meta: { workerVersion: string; computedAt: string },
    perIdentity: Readonly<Record<string, RunAsMeEligibilityOptions>> = {},
): RunAsMeEligibilitySnapshot {
    const out = eligibilityByCopy(agents, opts);
    const identities = Object.fromEntries(Object.entries(perIdentity).map(([id, own]) => [id, eligibilityByCopy(agents, own)]));
    const inputs = canonical({
        agents: agents.map(a => ({ name: a.name, namespace: a.namespace ?? null, packageId: a.packageId ?? null, packageScope: a.packageScope ?? null,
            tools: [...(a.tools ?? [])].sort(), mcpServers: [...(a.mcpServers ?? [])].sort(),
            resolvedMcpServers: [...(a.resolvedMcpServers ?? [])].sort(), inherit: a.inheritDefaultMcpServers === true }))
            .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
        catalog: opts.catalog, flags: opts.flags, context: opts.context ?? "root",
        identities: [...(opts.identityIds ?? ownerBoundIdentityIds())].sort(),
        perIdentity: Object.fromEntries(Object.entries(perIdentity).map(([id, own]) => [id, own.flags])),
    });
    return {
        schema: RUN_AS_ME_SNAPSHOT_SCHEMA,
        catalogHash: createHash("sha256").update(JSON.stringify(inputs)).digest("hex"),
        workerVersion: meta.workerVersion,
        computedAt: meta.computedAt,
        agents: out,
        identities,
    };
}

const NOT_PUBLISHED = "Which agents this identity can use is not published on this deployment yet";
const NOT_KNOWN = "Whether this identity can use this agent is not known";

/**
 * One copy's eligibility as a published snapshot records it. Fails closed: a missing, older or unreadable snapshot,
 * or a copy it does not list (or no copy the viewer may start), is not eligible. A hidden copy reads like an unknown one.
 * `identityId` asks for that exact owner-bound identity; an older worker's snapshot has only the combined answer, which
 * is never wider.
 */
export function runAsMeEligibilityFromSnapshot(snapshot: unknown, copyKey: string | null, identityId?: string | null): RunAsMeAgentEligibility & { reason: string | null } {
    const snap = snapshot as Partial<RunAsMeEligibilitySnapshot> | null | undefined;
    if (!snap || snap.schema !== RUN_AS_ME_SNAPSHOT_SCHEMA || !snap.agents || typeof snap.agents !== "object") {
        return { eligible: false, unsupported: [], reason: NOT_PUBLISHED };
    }
    const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
    // Only a snapshot without the per-identity part falls back to the combined answer; a malformed part answers nothing.
    const exact = Boolean(identityId) && snap.identities !== undefined;
    const own = exact && isRecord(snap.identities) && Object.hasOwn(snap.identities, identityId!) ? snap.identities[identityId!] : null;
    const agents = !exact ? snap.agents : isRecord(own) ? own : {};
    const entry = typeof copyKey === "string" && Object.hasOwn(agents, copyKey) ? agents[copyKey] : undefined;
    if (!entry || typeof entry.eligible !== "boolean" || !Array.isArray(entry.unsupported)) {
        return { eligible: false, unsupported: [], reason: NOT_KNOWN };
    }
    if (entry.eligible) return { eligible: true, unsupported: [], reason: null };
    return { eligible: false, unsupported: entry.unsupported, reason: entry.unsupported.length > 0 ? runAsMeBlockerSummary(entry.unsupported) : "Not available with this identity" };
}

export interface RunAsMeWorkerFence {
    ok: boolean;
    reason: string | null;
    /** Every live worker checks a session's exact identity, so an exact answer may be wider than the combined one. */
    exact?: boolean;
    /** For operators' logs; never shown to people. */
    blockingWorkers: string[];
}

/**
 * Whether every live worker runs the owner-bound agent check. A worker that is draining, or has not reported for
 * `staleMs`, does not count. No live worker, or any live worker without the check, closes the fence.
 */
export function runAsMeWorkerFence(
    workers: ReadonlyArray<{ workerNodeId?: string; phase?: string; updatedAt?: Date | string | null; info?: Record<string, unknown> | null }> | null | undefined,
    opts: { now?: Date; staleMs?: number } = {},
): RunAsMeWorkerFence {
    const now = (opts.now ?? new Date()).getTime();
    const staleMs = opts.staleMs ?? 120_000;
    const live = (Array.isArray(workers) ? workers : []).filter(w => {
        if (!w || w.phase === "draining") return false;
        const at = w.updatedAt instanceof Date ? w.updatedAt.getTime() : Date.parse(String(w.updatedAt ?? ""));
        return Number.isFinite(at) && now - at <= staleMs;
    });
    if (live.length === 0) return { ok: false, reason: "No worker is serving, so this identity cannot be checked.", blockingWorkers: [] };
    const blocking = live.filter(w => !(Number(w.info?.runAsMeAgentCheck) >= FIRST_WORKER_CHECK)).map(w => String(w.workerNodeId ?? "unknown"));
    return blocking.length > 0
        ? { ok: false, reason: "A worker that cannot check this identity is still serving. Try again after the rollout finishes.", blockingWorkers: blocking }
        : { ok: true, reason: null, blockingWorkers: [],
            ...(live.every(w => Number(w.info?.runAsMeAgentCheck) >= RUN_AS_ME_WORKER_CHECK) ? { exact: true } : {}) };
}

// ── Generic names (ASME-DELEAK): the same contracts, named for any identity; the old names stay until consumers move. ──

export type IdentitySupportSource = RunAsMeSupportSource;
export type IdentityEligibility = RunAsMeEligibility;
export type IdentityEligibilityOptions = RunAsMeEligibilityOptions;
export type IdentityEligibilitySnapshot = RunAsMeEligibilitySnapshot;
export const identityEligibility = runAsMeEligibility;
export const staticIdentitySupport = staticRunAsMeSupport;
export const buildIdentityEligibilitySnapshot = buildRunAsMeEligibilitySnapshot;

/** Where a worker publishes its eligibility snapshot (the PostgreSQL store, or a stand-in). */
export interface IdentityEligibilityPublisher {
    write(snapshot: IdentityEligibilitySnapshot): Promise<void>;
}

/** Publish an eligibility snapshot. True when written; false when there is no store or the write failed. Never throws, and never logs the store error. */
export async function publishIdentityEligibility(
    store: IdentityEligibilityPublisher | null | undefined,
    snapshot: IdentityEligibilitySnapshot,
): Promise<boolean> {
    if (!store || typeof store.write !== "function") return false;
    try {
        await store.write(snapshot);
        return true;
    } catch {
        // A store error can carry connection details or credentials: log a fixed line only.
        console.warn("[PilotSwarm] identity eligibility was not published");
        return false;
    }
}
