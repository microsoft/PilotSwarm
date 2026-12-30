import fs from "node:fs";
import { IDENTITY_BINDING_REQUIRED, identityBindError, systemRootBinding } from "./identity-registry.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentFiles, systemAgentUUID, systemChildAgentUUID, validateAgentDefinition, type AgentConfig } from "./agent-loader.js";
import {
    DURABLE_SESSION_LATEST_VERSION,
    DURABLE_SESSION_ORCHESTRATION_NAME,
} from "./orchestration-registry.js";
import type { SessionCatalog } from "./cms.js";
import type { OrchestrationInput, SerializableSessionConfig } from "./types.js";
import { SYSTEM_WORKFLOW_DESCRIPTORS } from "./workflow/system-workflows.js";

const __sdkDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * System-agent ids and names reserved for the SDK management tier (e.g.
 * `sandbox-manager`, owner of the locked ToolsSandbox Cleanup Workflow). Later
 * app/package tiers and programmatic `systemAgents` entries must never shadow
 * or claim these ids or names.
 */
export const RESERVED_SYSTEM_AGENT_IDS: ReadonlySet<string> = new Set(
    SYSTEM_WORKFLOW_DESCRIPTORS.map((descriptor) => descriptor.ownerAgentId),
);

export const RESERVED_SYSTEM_AGENT_NAMES: ReadonlySet<string> = new Set(
    SYSTEM_WORKFLOW_DESCRIPTORS.map((descriptor) => descriptor.ownerAgentId),
);

function normalizeSystemAgentIdentity(value: unknown): string {
    return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const RESERVED_SYSTEM_AGENT_ID_KEYS: ReadonlySet<string> = new Set(
    [...RESERVED_SYSTEM_AGENT_IDS].map(normalizeSystemAgentIdentity).filter(Boolean),
);

const RESERVED_SYSTEM_AGENT_NAME_KEYS: ReadonlySet<string> = new Set(
    [...RESERVED_SYSTEM_AGENT_NAMES].map(normalizeSystemAgentIdentity).filter(Boolean),
);

export function isReservedSystemAgentId(agentId: string | null | undefined): boolean {
    if (typeof agentId !== "string") return false;
    const key = normalizeSystemAgentIdentity(agentId);
    return key.length > 0 && RESERVED_SYSTEM_AGENT_ID_KEYS.has(key);
}

export function isReservedSystemAgentName(agentName: string | null | undefined): boolean {
    if (typeof agentName !== "string") return false;
    const key = normalizeSystemAgentIdentity(agentName);
    return key.length > 0 && RESERVED_SYSTEM_AGENT_NAME_KEYS.has(key);
}

export interface SystemAgentSessionPlan {
    agent: AgentConfig & { id: string };
    sessionId: string;
    parentSessionId?: string;
    depth: number;
}

export interface SystemAgentStartResult {
    agentId: string;
    agentName: string;
    sessionId: string;
    parentSessionId?: string;
    status: "started" | "existing" | "raced";
}

export function buildSystemAgentBootstrapPayload(
    agent: AgentConfig,
    defaultModel: string,
    opts: {
        sessionId: string;
        blobEnabled?: boolean;
        dehydrateThreshold: number;
        parentSessionId?: string;
        defaultReasoningEffort?: SerializableSessionConfig["reasoningEffort"];
        defaultContextTier?: SerializableSessionConfig["contextTier"];
    },
): {
    serializableConfig: SerializableSessionConfig;
    input: OrchestrationInput;
} {
    const serializableConfig: SerializableSessionConfig = {
        model: defaultModel,
        ...(Object.prototype.hasOwnProperty.call(opts, "defaultReasoningEffort")
            ? { reasoningEffort: opts.defaultReasoningEffort ?? null } : {}),
        ...(Object.prototype.hasOwnProperty.call(opts, "defaultContextTier")
            ? { contextTier: opts.defaultContextTier ?? null } : {}),
        boundAgentName: agent.name,
        agentIdentity: agent.id,
        promptLayering: {
            kind: agent.promptLayerKind ?? (agent.namespace === "pilotswarm" ? "pilotswarm-system-agent" : "app-system-agent"),
        },
        toolNames: agent.tools ?? undefined,
    };

    const input: OrchestrationInput = {
        sessionId: opts.sessionId,
        config: serializableConfig,
        sourceOrchestrationVersion: DURABLE_SESSION_LATEST_VERSION,
        iteration: 0,
        ...(agent.initialPrompt ? { prompt: agent.initialPrompt, bootstrapPrompt: true } : {}),
        ...(agent.initialRequiredTool ? { requiredTool: agent.initialRequiredTool } : {}),
        blobEnabled: opts.blobEnabled,
        dehydrateThreshold: opts.dehydrateThreshold,
        idleTimeout: -1,
        inputGracePeriod: -1,
        isSystem: true,
        agentId: agent.id,
        ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
    };

    return { serializableConfig, input };
}

function readPluginNamespace(absDir: string): string {
    const pluginJsonPath = path.join(absDir, "plugin.json");
    if (!fs.existsSync(pluginJsonPath)) return path.basename(absDir);
    try {
        const pluginJson = JSON.parse(fs.readFileSync(pluginJsonPath, "utf-8"));
        return typeof pluginJson.name === "string" && pluginJson.name.trim()
            ? pluginJson.name.trim()
            : path.basename(absDir);
    } catch {
        return path.basename(absDir);
    }
}

function loadSystemAgentsFromPluginDir(absDir: string, layer: "management" | "app"): AgentConfig[] {
    const agentsDir = path.join(absDir, "agents");
    if (!fs.existsSync(agentsDir)) return [];
    const namespace = readPluginNamespace(absDir);
    return loadAgentFiles(agentsDir)
        .filter((agent) => agent.system && agent.id)
        .map((agent) => ({
            ...agent,
            namespace,
            promptLayerKind: layer === "management" ? "pilotswarm-system-agent" : "app-system-agent",
        }));
}

export function loadSystemAgentConfigs(opts: {
    pluginDirs?: string[];
    disableManagementAgents?: boolean;
    systemAgents?: AgentConfig[];
} = {}): AgentConfig[] {
    const byId = new Map<string, AgentConfig>();
    if (!opts.disableManagementAgents) {
        const sdkPluginsDir = path.resolve(__sdkDir, "..", "plugins");
        for (const agent of loadSystemAgentsFromPluginDir(path.join(sdkPluginsDir, "mgmt"), "management")) {
            if (agent.id) byId.set(agent.id, agent);
        }
    }
    const registerLaterTier = (agent: AgentConfig, source: string): void => {
        if (!agent.id) return;
        if (isReservedSystemAgentId(agent.id)) {
            console.warn(
                `[PilotSwarm] System agent id "${agent.id}" is reserved for the SDK management tier; ignoring definition from ${source}.`,
            );
            return;
        }
        if (isReservedSystemAgentName(agent.name)) {
            console.warn(
                `[PilotSwarm] System agent name "${agent.name}" is reserved for the SDK management tier; ignoring definition from ${source}.`,
            );
            return;
        }
        byId.set(agent.id, agent);
    };
    for (const pluginDir of opts.pluginDirs ?? []) {
        const absDir = path.resolve(pluginDir);
        if (!fs.existsSync(absDir)) continue;
        for (const agent of loadSystemAgentsFromPluginDir(absDir, "app")) {
            registerLaterTier(agent, absDir);
        }
    }
    for (const agent of opts.systemAgents ?? []) {
        if (!agent.system || !agent.id) continue;
        const issues = validateAgentDefinition(agent);
        if (issues.length > 0) {
            throw new Error(`Invalid system agent "${agent.name}": ${issues.map((issue) => issue.message).join("; ")}`);
        }
        registerLaterTier(agent, "systemAgents");
    }

    return [...byId.values()];
}

export function resolveSystemAgentSessionPlans(agents: AgentConfig[]): SystemAgentSessionPlan[] {
    const systemAgentsById = new Map(
        agents
            .filter((agent): agent is AgentConfig & { id: string } => Boolean(agent.id))
            .map((agent) => [agent.id, agent]),
    );
    const sessionIdCache = new Map<string, string>();
    const depthCache = new Map<string, number>();
    const resolvingSessionIds = new Set<string>();

    const resolveSystemSessionId = (agent: AgentConfig & { id: string }): string => {
        const cached = sessionIdCache.get(agent.id);
        if (cached) return cached;
        if (resolvingSessionIds.has(agent.id)) {
            throw new Error(`Cyclic system-agent parent graph detected at "${agent.id}"`);
        }
        resolvingSessionIds.add(agent.id);
        const sessionId = agent.parent
            ? systemChildAgentUUID(
                systemAgentsById.get(agent.parent)
                    ? resolveSystemSessionId(systemAgentsById.get(agent.parent)!)
                    : systemAgentUUID(agent.parent),
                agent.id,
            )
            : systemAgentUUID(agent.id);
        resolvingSessionIds.delete(agent.id);
        sessionIdCache.set(agent.id, sessionId);
        return sessionId;
    };

    const resolveDepth = (agent: AgentConfig & { id: string }): number => {
        const cached = depthCache.get(agent.id);
        if (cached != null) return cached;
        const depth = agent.parent && systemAgentsById.get(agent.parent)
            ? resolveDepth(systemAgentsById.get(agent.parent)!) + 1
            : 0;
        depthCache.set(agent.id, depth);
        return depth;
    };

    return [...systemAgentsById.values()]
        .map((agent) => ({
            agent,
            sessionId: resolveSystemSessionId(agent),
            parentSessionId: agent.parent
                ? (systemAgentsById.get(agent.parent)
                    ? resolveSystemSessionId(systemAgentsById.get(agent.parent)!)
                    : systemAgentUUID(agent.parent))
                : undefined,
            depth: resolveDepth(agent),
        }))
        .sort((a, b) => a.depth - b.depth);
}

function filterPlansForTarget(plans: SystemAgentSessionPlan[], agentId?: string): SystemAgentSessionPlan[] {
    if (!agentId) return plans;
    const byId = new Map(plans.map((plan) => [plan.agent.id, plan]));
    const included = new Set<string>();
    let current = byId.get(agentId);
    while (current) {
        included.add(current.agent.id);
        current = current.agent.parent ? byId.get(current.agent.parent) : undefined;
    }
    return plans.filter((plan) => included.has(plan.agent.id));
}

export async function startSystemAgents(opts: {
    catalog: Pick<SessionCatalog, "getSession" | "createSession" | "updateSession" | "hasSessionRow" | "detachSystemSessionFromAbsentParent">;
    duroxideClient: any;
    agents: AgentConfig[];
    defaultModel: string;
    defaultReasoningEffort?: SerializableSessionConfig["reasoningEffort"];
    defaultContextTier?: SerializableSessionConfig["contextTier"];
    modelResolutionSource?: string;
    blobEnabled?: boolean;
    dehydrateThreshold: number;
    agentId?: string;
    /**
     * Called before starting an orchestration for a RETAINED session id.
     * The provider ledger's exactly-once claim is (session_id, turn_index)
     * and the fresh lifetime counts turns from zero again — the callback
     * advances the session's ledger base past every existing row so the
     * settle proc lands the new lifetime's turns on fresh keys instead of
     * silently dropping them as replays.
     */
    prepareRetainedSessionLedger?: (sessionId: string) => Promise<void>;
    log?: (message: string) => void;
    warn?: (message: string) => void;
}): Promise<SystemAgentStartResult[]> {
    const plans = filterPlansForTarget(resolveSystemAgentSessionPlans(opts.agents), opts.agentId);
    const results: SystemAgentStartResult[] = [];

    for (const plan of plans) {
        const { agent, sessionId } = plan;
        let { parentSessionId } = plan;
        const orchestrationId = `session-${sessionId}`;
        try {
            const existingRow = await opts.catalog.getSession(sessionId).catch(() => null);
            // An agent may name a parent that this deployment does not run (parent: pilotswarm with disableManagementAgents).
            // No session runs under a parent that never existed, so the agent is a root; a deleted parent still refuses.
            if (parentSessionId && !opts.agents.some((candidate) => candidate.id === agent.parent)
                && await opts.catalog.hasSessionRow?.(parentSessionId) === false) {
                parentSessionId = undefined;
                if (existingRow?.parentSessionId) await opts.catalog.detachSystemSessionFromAbsentParent?.(sessionId);
            }
            const needsOrchestrationStart = Boolean(existingRow)
                && (!existingRow!.orchestrationId || existingRow!.state === "pending");
            if (existingRow && !needsOrchestrationStart) {
                if (existingRow.model && existingRow.model !== opts.defaultModel) {
                    opts.warn?.(
                        `[PilotSwarmWorker] System agent ${agent.name} is reusing persisted session ${sessionId.slice(0, 8)} ` +
                        `with model ${existingRow.model}, while configured defaultModel is ${opts.defaultModel}. ` +
                        `Reset the system session if you want it recreated under the configured default.`,
                    );
                }
                results.push({
                    agentId: agent.id,
                    agentName: agent.name,
                    sessionId,
                    ...(parentSessionId ? { parentSessionId } : {}),
                    status: "existing",
                });
                continue;
            }

            const { input } = buildSystemAgentBootstrapPayload(agent, opts.defaultModel, {
                sessionId,
                blobEnabled: opts.blobEnabled,
                dehydrateThreshold: opts.dehydrateThreshold,
                ...(Object.prototype.hasOwnProperty.call(opts, "defaultReasoningEffort")
                    ? { defaultReasoningEffort: opts.defaultReasoningEffort ?? null } : {}),
                ...(Object.prototype.hasOwnProperty.call(opts, "defaultContextTier")
                    ? { defaultContextTier: opts.defaultContextTier ?? null } : {}),
                ...(parentSessionId ? { parentSessionId } : {}),
            });

            if (!existingRow) {
                await opts.catalog.createSession(sessionId, {
                    model: opts.defaultModel,
                    ...(Object.prototype.hasOwnProperty.call(opts, "defaultReasoningEffort")
                        ? { reasoningEffort: opts.defaultReasoningEffort ?? undefined } : {}),
                    ...(Object.prototype.hasOwnProperty.call(opts, "defaultContextTier")
                        ? { contextTier: opts.defaultContextTier ?? null } : {}),
                    ...(opts.modelResolutionSource ? { modelResolutionSource: opts.modelResolutionSource } : {}),
                    // A system root resolves its binding deliberately (never an implicit default); none refuses the create.
                    ...(parentSessionId ? { parentSessionId } : systemRootBindingOrRefuse()),
                    isSystem: true,
                    agentId: agent.id,
                    splash: agent.splash ?? undefined,
                    splashMobile: agent.splashMobile ?? undefined,
                });
            } else if (needsOrchestrationStart) {
                await opts.catalog.updateSession(sessionId, {
                    model: opts.defaultModel,
                    ...(Object.prototype.hasOwnProperty.call(opts, "defaultReasoningEffort")
                        ? { reasoningEffort: opts.defaultReasoningEffort ?? null } : {}),
                    ...(Object.prototype.hasOwnProperty.call(opts, "defaultContextTier")
                        ? { contextTier: opts.defaultContextTier ?? null } : {}),
                    ...(opts.modelResolutionSource
                        ? { modelResolutionSource: opts.modelResolutionSource } : {}),
                    agentId: agent.id,
                });
            }
            const title = agent.title ?? (agent.name.charAt(0).toUpperCase() + agent.name.slice(1) + " Agent");
            await opts.catalog.updateSession(sessionId, { title });

            if (opts.prepareRetainedSessionLedger) {
                // input.iteration is NOT the vehicle for this: a nonzero
                // iteration tells the turn to RESUME a session file the fresh
                // lifetime does not have (verified live — an unbroken resume
                // fail-loop). The base lives on the session row and the
                // settle proc applies it.
                await opts.prepareRetainedSessionLedger(sessionId).catch(() => {});
            }
            await opts.duroxideClient.startOrchestrationVersioned(
                orchestrationId,
                DURABLE_SESSION_ORCHESTRATION_NAME,
                input,
                DURABLE_SESSION_LATEST_VERSION,
            );

            await opts.catalog.updateSession(sessionId, {
                orchestrationId,
                state: "running",
                lastActiveAt: new Date(),
            });

            opts.log?.(`[PilotSwarmWorker] System agent started: ${agent.name} (${sessionId.slice(0, 8)})`);
            results.push({
                agentId: agent.id,
                agentName: agent.name,
                sessionId,
                ...(parentSessionId ? { parentSessionId } : {}),
                status: "started",
            });
        } catch (err: any) {
            if (err.message?.includes("already exists") || err.message?.includes("duplicate")) {
                const current = await opts.catalog.getSession(sessionId).catch(() => null);
                if (current && (!current.orchestrationId || current.state === "pending")) {
                    await opts.catalog.updateSession(sessionId, {
                        orchestrationId,
                        state: "running",
                        lastActiveAt: new Date(),
                    });
                }
                results.push({
                    agentId: agent.id,
                    agentName: agent.name,
                    sessionId,
                    ...(parentSessionId ? { parentSessionId } : {}),
                    status: "raced",
                });
                continue;
            }
            opts.warn?.(`[PilotSwarmWorker] System agent ${agent.name} start failed: ${err.message}`);
            throw err;
        }
    }

    return results;
}

/** The system root's exact name and pin (systemRootBinding), or IDENTITY_BINDING_REQUIRED before any write. */
function systemRootBindingOrRefuse(): { identityId: string; identityPin: string } {
    const binding = systemRootBinding();
    if (!binding) throw identityBindError(IDENTITY_BINDING_REQUIRED);
    return { identityId: binding.identityId, identityPin: binding.identityPin };
}
