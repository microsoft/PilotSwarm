import type { NativeTaskAccess } from "./native-task-policy.js";
import type { CopilotSession, CustomAgentConfig, SessionHooks, Tool } from "@github/copilot-sdk";

/** "off" remains in the type for per-session state (system sessions, a session without native access). */
export type NativeSubagentMode = "off" | "sync";

export const NATIVE_SUBAGENTS_OFF_IGNORED = "PILOTSWARM_NATIVE_SUBAGENTS=off is ignored: native tasks are always on.";
let warnedOffIgnored = false;

/**
 * The worker setting. Native tasks are always on: unset, "", "off" and "sync"
 * all resolve to "sync". An explicit "off" logs one warning per process.
 * Any other value still fails, so a typo is not silently accepted.
 */
export function resolveNativeSubagents(value: unknown = process.env.PILOTSWARM_NATIVE_SUBAGENTS,
    warn: (message: string) => void = message => console.warn(message)): NativeSubagentMode {
    if (value === "off") {
        if (!warnedOffIgnored) { warnedOffIgnored = true; warn(NATIVE_SUBAGENTS_OFF_IGNORED); }
        return "sync";
    }
    if (value == null || value === "" || value === "sync") return "sync";
    throw new Error("nativeSubagents / PILOTSWARM_NATIVE_SUBAGENTS must be off or sync");
}

/** Test hook: let the next explicit "off" warn again. */
export function resetNativeSubagentsWarning(): void { warnedOffIgnored = false; }

// Scope native workers to CLI tools. In particular, do not inherit the
// parent's PilotSwarm tools or loaded durable-agent definitions.
export const NATIVE_SUBAGENT_TOOLS = ["view", "grep", "rg", "glob", "bash", "powershell", "read_bash", "read_powershell", "list_bash", "stop_bash", "stop_powershell"];
export const NATIVE_BUILTIN_AGENTS = ["explore", "task", "general-purpose", "code-review", "research", "security-review", "rubber-duck", "rem-agent"];
export const UNADOPTED_RUNTIME_TOOLS = [
    "semantic_code_search", "run_dynamic_workflow", "dynamic_workflows_manage",
];
export const NATIVE_EXCLUDED_TOOLS = [
    "write_agent", "manage_schedule", "run_factory", "factories_manage",
    ...UNADOPTED_RUNTIME_TOOLS,
];
const names = new Set(["swarm-explore", "swarm-task"]);
const childTools = new Set(NATIVE_SUBAGENT_TOOLS);

export const NATIVE_SUBAGENT_GUIDANCE = `
## Native local delegation
Choose delegation by role fit, expected lifetime, scale, execution location, and the user's intent.
Before delegating, inspect the current caller-visible agent catalog already in context, or call
ps_list_agents if that catalog is not available. It includes static deployment agents and enabled
published agents available to this user. Compare primary purpose, capabilities, and source access.
A helpful tool alone does not establish role fit; do not repurpose an unrelated specialist.
If a specialist fits, prefer spawn_agent(agent_name=<exact catalog name>, task=<assignment>)
over a generic durable agent or native task. Do not invent names or recreate the specialist's persona.
A specialist can perform its own intake: spawn the matching role rather than asking the user for
details that role is designed to collect. Named task supplies the assignment; its definition supplies
instructions, tools, and startup requirements. Do not override system_message or tool_names.
If no specialist fits, choose native or durable execution using the rules below. Do not delegate
against an explicit user prohibition, or choose a specialist that cannot meet the required execution location.
User words such as "subagent", "sub-agent", "spawn", or "spin off" are strong hints for durable spawn_agent:
default to durable when the intended mechanism is otherwise ambiguous; short duration alone does not
override that hint. "Spin off an agent to summarize the README" therefore favors durable execution.
These are contextual hints, not literal keyword rules: "spawn a native task" still asks for native
execution when its lifetime and capabilities fit.
Prefer durable spawn_agent for expected long-running sessions, broad scale-out across independently
managed work, ongoing monitoring, work outliving this turn, recovery across restarts, or cross-worker work.
Native tasks share this worker and the parent's turn time budget; they are not independent durable sessions.
Filesystem sharing is only between a native task and its IMMEDIATE parent session.
If you are a durable child, a path reported by your durable parent or sibling is not
your local file. Before asking your native task to process it, use read_artifact(toFile)
to materialize that session's published artifact in YOUR working directory, then pass
your local path to task. Native tasks have no artifact tools and cannot fetch it for you.
The presence of a producer path alongside an artifact reference does not establish
shared storage, even when the request explicitly asks you to use a native task.
Use native task for bounded, synchronously awaited local work that fits this turn and benefits from separate context:
task(agent_type="swarm-explore", mode="sync") for investigation, or task(agent_type="swarm-task", mode="sync")
for tests, builds, and verbose commands.
Same-worker files and uncommitted changes favor native execution
when the user has left the delegation mechanism open. Local files alone do not cancel a durable hint:
"use subagents in parallel to compare README.md and package.json" favors durable children with source
access or artifact handoff, even though the files are small. An explicit requirement to execute in this
exact checkout with uncommitted edits, however, favors native tasks when the work fits this turn.
Preserve explicit topology: separate agents/sessions that themselves run native tasks means spawn_agent
children, each using native tasks within its own turn. Do not collapse that into native tasks in the parent.
Resolve "spawn separate subagents for this" from the existing objective and results; do not ask the user
to repeat an established task. Ask only when missing information materially blocks useful action.
Use judgment rather than a fixed duration or agent-count threshold. Simple work without a delegation
request is best done directly. A matching named role takes priority over native convenience.
Durable children may run on another worker: provide task context and repository access or artifacts;
do not assume they can read this worker's local paths. Explain briefly if explicit native execution
cannot satisfy a required lifetime or capability, and use a durable agent to meet that requirement.
Provide full context and ask for findings/results. Simple lookups are best done directly.
Native workers have local CLI tools only. They return results through task.
PilotSwarm child contracts, facts, wake-ups, and complete_agent apply ONLY to spawn_agent children.
Native background mode and write_agent are unavailable.
swarm-explore and swarm-task inherit the parent model, reasoning effort, and context tier.
Omit the model, reasoning_effort, and context_tier arguments; overrides are unavailable.
`;

export const NATIVE_SUBAGENT_GUIDANCE_V2 = `
## Native local delegation
Native task(agent_type="swarm-explore", mode="sync") performs bounded investigation;
task(agent_type="swarm-task", mode="sync") performs bounded commands or builds.
Use them to keep verbose, verdict-shaped work out of your own context: test runs and failure triage,
log or diff reading, searches, debug loops, screenshot checks. Ask for a short verdict, the evidence
(file:line, counts, artifact paths) and what remains uncertain.
A task call runs alongside the other tool calls in the same response.
Native tasks run on the immediate parent's worker, share its files and turn budget, and return results directly.
They are not independent durable sessions. Follow the base and selected workflow instructions when choosing direct, native or durable execution.
Provide the objective, relevant instructions, exact scope, input/artifact locations and expected evidence.
A durable parent's or sibling's local paths are not this session's files: materialize published artifacts with read_artifact(toFile) first.
Native workers have local CLI tools only unless an explicit external-tool allowlist is shown.
Durable child contracts, timers and complete_agent apply only to spawn_agent children.
Native background mode, nested delegation and scheduling are unavailable.
Native tasks inherit the parent model, reasoning effort and context tier.
Omit the model, reasoning_effort, and context_tier arguments; overrides are unavailable.
`;

/**
 * The same guidance for a session with a sandbox. `tasks` are the native tasks that this sandbox admits, with their
 * tools. Null without any: the session then has no `task` tool.
 */
export function sandboxNativeTaskGuidance(tasks: ReadonlyMap<string, ReadonlySet<string>>): string | null {
    if (tasks.size === 0) return null;
    const lines = [...tasks].map(([name, tools]) => {
        const use = name === "swarm-explore" ? " performs bounded investigation"
            : name !== "swarm-task" ? "" : tools.has("bash") ? " performs bounded commands or builds" : " performs bounded work with files, without a shell";
        const more = [...tools].filter(tool => !childTools.has(tool));
        return `- task(agent_type="${name}", mode="sync")${use}${more.length ? `, also with ${more.join(", ")}` : ""}.`;
    });
    return `
## Native local delegation
This session has these native tasks, and no others:
${lines.join("\n")}
Use them to keep verbose, verdict-shaped work out of your own context: test runs and failure triage,
log or diff reading, searches, debug loops. Ask for a short verdict, the evidence
(file:line, counts, artifact paths) and what remains uncertain.
A native task runs in this session's sandbox with tools of that sandbox. It shares its files and your turn budget, and returns its result directly.
It has no MCP servers. It cannot delegate, schedule work or leave a command running.
Provide the objective, relevant instructions, exact scope, input locations and expected evidence.
Files of a durable parent or sibling may not be in this sandbox: get published artifacts with read_artifact(toFile) first.
Durable child contracts, timers and complete_agent apply only to spawn_agent children.
Native tasks inherit your model and settings: omit the model, reasoning_effort, and context_tier arguments.
`;
}

export function nativeSubagentGuidance(access?: NativeTaskAccess, version: "v1" | "v2" = "v1"): string {
    if (!access) return version === "v2" ? NATIVE_SUBAGENT_GUIDANCE_V2 : NATIVE_SUBAGENT_GUIDANCE;
    const profiles = version === "v2"
        ? `Available investigation profile: task(agent_type="swarm-explore", mode="sync").
Available command/build profile: task(agent_type="swarm-task", mode="sync").`
        : `For substantial bounded investigations, use task(agent_type="swarm-explore", mode="sync").
For bounded commands or builds, use task(agent_type="swarm-task", mode="sync").`;
    return `## Native local delegation
${profiles}
Native tasks inherit the parent model and reasoning settings: omit overrides. Supply the objective,
relevant agent/skill excerpts, exact scope, repository/worktree identifiers, and expected evidence.
Tasks can use local CLI tools plus their exact external-tool allowlist:
${JSON.stringify(access.tools)}
Repository-cache files live remotely: use the allowlisted repository tools rather than assuming
those paths exist locally. Tools outside the allowlist stay with the parent. Task execution is
synchronous; do not create durable sessions, schedule work, or detach commands. Follow the bound
agent's policy for whether the user must explicitly request durable delegation.`;
}

/**
 * Stage 2 review S2RT-F1: the tools a native worker may use in the subtree of a Workflow agent state that limits its tools
 * (FU-17): the state's list, as the agent sees each name (an MCP tool also as `server/tool` or `server-tool`), never the
 * state session's own complete_workflow_node. null when no state limits it.
 */
export class NativeWorkflowToolLimit {
    private readonly names: Set<string>;
    constructor(limit: readonly string[]) {
        this.names = new Set(limit.filter(name => name !== "complete_workflow_node"));
    }
    /**
     * Whether a worker may use `tool`: a CLI or PilotSwarm tool by its exact name, an MCP tool as `server/tool` (its
     * declaration and MCP call) or `server-tool` (its hook name). A listed `server/tool` and `server-tool` name the same
     * MCP tool. A bare listed name never allows an MCP tool of that name on any server (final review FSS-F1), and the hook
     * form of a listed `server/tool` is allowed (FRT-F1), as NativeTaskAccess.allowsHook matches it.
     */
    allows(tool: string): boolean {
        if (this.names.has(tool)) return true;
        if (tool.includes("/")) return this.names.has(tool.replace("/", "-"));
        for (const name of this.names) if (name.includes("/") && name.replace("/", "-") === tool) return true;
        return false;
    }
    /** `tools` without the ones the limit does not allow. */
    filter(tools: readonly string[]): string[] {
        return tools.filter(tool => this.allows(tool));
    }
    /** MCP server grants with only the tools the limit allows (a server left with none is dropped). */
    filterMcp(servers: Record<string, any> | undefined): Record<string, any> {
        const out: Record<string, any> = {};
        for (const [server, config] of Object.entries(servers ?? {})) {
            const tools = Array.isArray(config?.tools) ? config.tools.filter((tool: string) => tool !== "*" && this.allows(`${server}/${tool}`)) : [];
            if (tools.length) out[server] = { ...config, tools };
        }
        return out;
    }
}

export function nativeWorkflowToolLimit(limit: readonly string[] | null | undefined): NativeWorkflowToolLimit | undefined {
    return Array.isArray(limit) ? new NativeWorkflowToolLimit(limit) : undefined;
}

/**
 * A native task's MCP selection is { <server>: { tools } } only. A server definition (command, URL, headers, env) must
 * never reach a native agent: its servers are the session's own dispatch of this selection. Throws otherwise.
 */
export function assertNativeMcpSelection(servers: Record<string, unknown> | undefined): void {
    for (const [server, entry] of Object.entries(servers ?? {})) {
        const keys = entry && typeof entry === "object" ? Object.keys(entry) : [];
        if (keys.length !== 1 || keys[0] !== "tools" || !Array.isArray((entry as { tools?: unknown }).tools)) {
            throw new Error(`NATIVE_MCP_RAW_DEFINITION: native task MCP server "${server}" carries a server definition; only its dispatch may reach the CLI.`);
        }
    }
}

/**
 * A native task's MCP entries as the CLI gets them: each must be a gate endpoint this worker issued (describe answers
 * for it), and none may be a STDIO launch (native tasks have no STDIO MCP for now). Throws otherwise.
 */
export function assertNativeMcpEntries(servers: Record<string, any>, describe: (cfg: any) => Record<string, unknown> | null): void {
    for (const [server, cfg] of Object.entries(servers)) {
        if (typeof cfg?.command === "string" || cfg?.type === "stdio") {
            throw new Error(`NATIVE_MCP_STDIO: native task MCP server "${server}" is a STDIO launch; native tasks have no STDIO MCP.`);
        }
        if (typeof cfg?.url !== "string" || !describe(cfg) || cfg.headers !== undefined) {
            throw new Error(`NATIVE_MCP_RAW_DEFINITION: native task MCP server "${server}" is not a gate endpoint of this worker.`);
        }
    }
}

export function nativeSubagentDefinitions(model: string, access?: NativeTaskAccess, limit?: NativeWorkflowToolLimit): CustomAgentConfig[] {
    if (access) for (const task of ["swarm-explore", "swarm-task"] as const) assertNativeMcpSelection(access.mcpServers[task]);
    return limitNativeAgents([
        { name: "swarm-explore", description: "Explore the local workspace and return concise source-backed findings.",
            prompt: "Investigate the delegated question in the local workspace. Return concise findings with file references. Do not edit files. If you need user input or durable tools, report that to the parent. Complete the assigned investigation and return.", },
        { name: "swarm-task", description: "Run local tests, builds, and commands; summarize success and include failure details.",
            prompt: "Perform the delegated commands in the local workspace. Return a concise outcome; include actionable error details on failure. Await your commands; do not detach processes or schedule later work. If you need user input or durable tools, report that to the parent.", },
    ].map(agent => ({ ...agent, model, tools: [...NATIVE_SUBAGENT_TOOLS, ...(access?.tools[agent.name as "swarm-explore" | "swarm-task"] ?? [])],
        // The selection only ({ tools } per server): the session replaces it with its own dispatch before the CLI starts.
        ...(access ? { mcpServers: access.mcpServers[agent.name as "swarm-explore" | "swarm-task"] as Record<string, any>,
            description: agent.name === "swarm-explore"
                ? "Investigate local files and allowlisted external sources; return concise source-backed findings."
                : "Perform bounded local work with explicitly granted external tools and report results.",
            prompt: (agent.name === "swarm-explore"
                ? "Investigate the delegated question using local files or allowlisted external sources. Return concise findings with source references. Do not edit files."
                : agent.prompt) + " You may also use the explicitly listed external tools, under the parent's existing permissions. Repository-cache paths are remote; use the supplied repository tools. Return findings to the parent; do not create sessions, schedule work or launch detached processes." } : {}), infer: true })), limit);
}

/**
 * S2RT-F1: native worker definitions (the swarm workers and adopted repository agents) inside a Workflow agent state's tool
 * limit: their tools and MCP grants are cut to the limit. Unchanged without a limit.
 */
export function limitNativeAgents(agents: CustomAgentConfig[], limit?: NativeWorkflowToolLimit): CustomAgentConfig[] {
    if (!limit) return agents;
    return agents.map(agent => ({
        ...agent,
        tools: limit.filter(agent.tools ?? NATIVE_SUBAGENT_TOOLS),
        ...((agent as { mcpServers?: Record<string, any> }).mcpServers ? { mcpServers: limit.filterMcp((agent as { mcpServers?: Record<string, any> }).mcpServers) } : {}),
    }));
}

/** Session workspaces: the adopted repo agents of one session (workspace-repo-agents.ts RepoAgentAccess). */
export interface NativeRepoAgents {
    has(name: string): boolean;
    allowsHook(sessionId: string, toolName: string): boolean;
}

/** Native execution remains in the CLI. Compose policy around the native tool. */
export function nativeSubagentHooks(model: string, hooks?: SessionHooks, canAdmit: () => boolean = () => true, access?: NativeTaskAccess, repoAgents?: NativeRepoAgents,
    limit?: NativeWorkflowToolLimit, bareModel?: string): SessionHooks {
    return {
        ...hooks,
        onPreMcpToolCall: async (input, invocation) => {
            // S2RT-F1: a worker in a Workflow agent state's subtree uses only the state's tools.
            if (input.sessionId !== invocation.sessionId && limit && !limit.allows(`${input.serverName}/${input.toolName}`)) {
                throw new Error("This Workflow step limits its tools; a native task cannot use this MCP tool.");
            }
            if (input.sessionId !== invocation.sessionId && !access?.allows(input.sessionId, `${input.serverName}/${input.toolName}`)) {
                throw new Error("Native task MCP tool is not allowlisted");
            }
            return hooks?.onPreMcpToolCall?.(input, invocation);
        },
        onPreToolUse: async (input, invocation) => {
            const previous = await hooks?.onPreToolUse?.(input, invocation);
            if (previous?.permissionDecision === "deny") return previous;
            const deny = (reason: string) => ({ ...previous, permissionDecision: "deny" as const, permissionDecisionReason: reason });
            const isChild = Boolean(input.sessionId && input.sessionId !== invocation.sessionId);
            // S2RT-F1: a worker in a Workflow agent state's subtree uses only the state's tools, whatever it was declared.
            if (isChild && limit && !limit.allows(input.toolName)) {
                return deny(`This Workflow step limits its tools; a native task cannot use ${input.toolName}. Return this request to your PilotSwarm parent.`);
            }
            if (isChild && !childTools.has(input.toolName) && !access?.allowsHook(input.sessionId, input.toolName)
                && !repoAgents?.allowsHook(input.sessionId, input.toolName)) {
                return deny("Native workers can use only local CLI tools. Return this request to your PilotSwarm parent.");
            }
            if (NATIVE_EXCLUDED_TOOLS.includes(input.toolName)) {
                return deny("Detached native work is unavailable. Use task with mode=sync or PilotSwarm spawn_agent.");
            }
            const args = previous?.modifiedArgs ?? input.toolArgs;
            if (isChild && (input.toolName === "bash" || input.toolName === "powershell")) {
                const shell = args as Record<string, unknown> | undefined;
                if (shell?.detach === true || (shell?.mode !== undefined && shell.mode !== "sync")) {
                    return deny("Native workers must await commands; detached/background shells are unavailable.");
                }
            }
            if (input.toolName !== "task") return previous;
            if (!canAdmit()) return deny("Native tasks are disabled by current feature policy for this turn. Use a durable spawn_agent if needed.");
            if (!args || typeof args !== "object" || Array.isArray(args)) return deny("task arguments must be an object");
            const task = args as Record<string, unknown>;
            if (!names.has(String(task.agent_type)) && !repoAgents?.has(String(task.agent_type))) {
                return deny(repoAgents
                    ? "Use the native swarm-explore or swarm-task agent, or an adopted repo agent."
                    : "Use the native swarm-explore or swarm-task agent.");
            }
            if (task.mode !== undefined && task.mode !== "sync") return deny("Use task(mode=sync). Background native tasks are unavailable on this worker.");
            if (task.model !== undefined && task.model !== model && (!bareModel || task.model !== bareModel)) {
                return deny("Native workers must use the parent session model; omit the model override.");
            }
            if (task.reasoning_effort !== undefined || task.context_tier !== undefined) {
                return deny("Native reasoning/context settings are managed by the worker; omit overrides.");
            }
            // Pin the admitted parent model rather than allowing runtime-specific
            // specialist defaults or an application hook to change providers.
            return { ...previous, modifiedArgs: { ...task, mode: "sync", model } };
        },
    };
}

export function isNativeChildEvent(event: any): boolean {
    return Boolean(event?.agentId || event?.data?.nativeAgentId || event?.data?.parentToolCallId);
}

/** Retire reusable native agents before the worker can snapshot or release its lock.
 * Do not waitForPending(): its ten-minute wait may schedule follow-up turns.
 * A timeout/failure rejects the activity rather than claiming a safe boundary.
 */
export async function settleNativeSubagents(session: { rpc: { tasks: { list(): Promise<{ tasks: Array<{ id: string; type: string; status: string }> }>; cancel(args: { id: string }): Promise<unknown>; remove(args: { id: string }): Promise<unknown> } } }, { timeoutMs = 5_000, rejectRunning = false }: { timeoutMs?: number; rejectRunning?: boolean } = {}): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const timeoutError = () => new Error("Native subagent cleanup timed out; turn cannot commit");
    const checked = async <T,>(operation: Promise<T>): Promise<T> => {
        const result = await operation;
        // A timed-out RPC can resolve later. It must never continue into a
        // subsequent turn and cancel that turn's newly created native agents.
        if (expired) throw timeoutError();
        return result;
    };
    const settle = async () => {
        const tasks = (await checked(session.rpc.tasks.list())).tasks.filter(task => task.type === "agent");
        const hadRunning = tasks.some(task => task.status === "running");
        for (const task of tasks) {
            if (task.status === "running" || task.status === "idle") {
                await checked(session.rpc.tasks.cancel({ id: task.id }));
            }
        }
        const remaining = (await checked(session.rpc.tasks.list())).tasks.filter(task => task.type === "agent");
        if (remaining.some(task => task.status === "running" || task.status === "idle")) {
            throw new Error("Native subagent cleanup failed: a native agent is still active");
        }
        for (const task of remaining) await checked(session.rpc.tasks.remove({ id: task.id }));
        if (rejectRunning && hadRunning) {
            throw new Error("Native execution contract violated: agent was still running after parent completion (cancelled)");
        }
    };
    try {
        await Promise.race([
            settle(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => { expired = true; reject(timeoutError()); }, timeoutMs);
            }),
        ]);
    } finally { if (timer) clearTimeout(timer); }
}

/** Defense in depth if a CLI tool name collides with an external tool name.
 * Apply both at declaration time and when per-turn handlers are refreshed.
 */
export function guardNativeExternalTools(tools: Tool<any>[], parentSessionId: string, access?: NativeTaskAccess): Tool<any>[] {
    return tools.map(tool => {
        const handler = tool.handler;
        if (!handler) return tool;
        return {
            ...tool,
            handler: (args, invocation) => {
                if (access) return access.invoke(tool, args, invocation, parentSessionId);
                if (invocation.sessionId !== parentSessionId) {
                    throw new Error("Native workers cannot invoke PilotSwarm external tools; return the request to the parent.");
                }
                return handler(args, invocation);
            },
        };
    });
}
