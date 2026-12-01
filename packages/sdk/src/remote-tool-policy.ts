/**
 * @internal The remote tool policy: what a session on a remote runtime is declared and may call.
 *
 * A remote session's tool calls come from an untrusted host. The remote runtime decides when a tool of the session is called and with which
 * arguments, and the handler runs here, on the worker. So no argument may name a worker path, and a tool whose work is this worker's own (its
 * folders, its processes, a Workflow whose steps run here) is never declared to a remote session. A tool with such an argument is declared
 * without it. Every other PilotSwarm tool keeps its declaration: none of its arguments names a path on this worker or a process to start here.
 */

/** `"exclude"`: never declared to a remote session, and refused if called anyway. A list: declared, and a call that carries one of these arguments is refused. */
export type RemoteToolRule = "exclude" | readonly string[];

/** The answer to a Workflow start or delegation by a session on a compute target: a Workflow's steps would run on this worker. */
export const REMOTE_WORKFLOW_REFUSAL = "Workflows are not available to a session on a compute target yet.";

/** The answer to a capture of a child's tools from a session on a compute target: the grant would be built from what its remote runtime reports. */
export const REMOTE_CAPTURE_REFUSAL = "capturing the tools of a session on a compute target is not supported; no child was created";

/**
 * What a remote session's prompt adds after PilotSwarm's base instructions (SessionManager, withRemoteFilesNote): the base prompt and a sub-agent's
 * preamble tell the model to move files with `fromFile` and `toFile`, which a remote session is neither declared nor allowed.
 */
export const REMOTE_FILES_NOTE = [
    "## This session runs on a remote host",
    "Your tools and files are on a remote host, not on a PilotSwarm worker. Pass a file to an artifact as inline content, never by file path: "
        + "write_artifact takes `content` (with encoding \"base64\" for a small binary file), and read_artifact returns the content inline. "
        + "`fromFile` and `toFile` are not available in this session; this replaces any instruction to use them.",
].join("\n\n");

/** The Workflow tools. */
export const REMOTE_WORKFLOW_TOOLS: readonly string[] = Object.freeze([
    "workflow_definition", "spawn_workflow", "update_workflow", "read_workflow", "send_workflow_input", "enable_workflows",
    "respond_session_request", "complete_workflow_node", "child_workflows",
]);

/** Every PilotSwarm tool the policy limits for a remote session, in one table. A tool not named here is declared and called as for any session. */
export const REMOTE_TOOL_POLICY: ReadonlyMap<string, RemoteToolRule> = new Map<string, RemoteToolRule>([
    // Session workspaces attach this worker's folders and answer with their paths; load_agent reads an agent file on this worker.
    ["set_session_workspace", "exclude"],
    ["get_session_workspace", "exclude"],
    ["load_agent", "exclude"],
    ...REMOTE_WORKFLOW_TOOLS.map((name) => [name, "exclude"] as [string, RemoteToolRule]),
    // Each starts a process on this worker, with the worker's credentials, from its arguments.
    ["get_infrastructure_stats", "exclude"],
    ["scale_workers", "exclude"],
    // A worker file read into an artifact, or an artifact written to a worker file.
    ["write_artifact", ["fromFile"]],
    ["read_artifact", ["toFile"]],
    // A skill loaded from a worker folder, or one so loaded dropped. load_skill by name stays: it returns the session's own skills.
    ["load_skill", ["path", "unload"]],
    // A sub-agent's workspace is a folder of this worker.
    ["spawn_agent", ["workspace"]],
]);

/** What a remote session's call of `name` with `args` is answered with instead of running, or null when the handler may run. */
export function remoteToolRefusal(name: string, args: unknown): string | null {
    const rule = REMOTE_TOOL_POLICY.get(name);
    if (rule === undefined) return null;
    if (rule === "exclude") {
        return REMOTE_WORKFLOW_TOOLS.includes(name) ? `Error: ${REMOTE_WORKFLOW_REFUSAL}`
            : `Error: ${name} is not available to a session on a compute target.`;
    }
    const named = args !== null && typeof args === "object" ? rule.filter((arg) => Object.hasOwn(args, arg)) : [];
    return named.length === 0 ? null
        : `Error: ${name} does not take ${named.join(", ")} in a session on a compute target: no tool call of a remote runtime may name a path on this worker.`;
}

type PolicyTool = { name: string; handler?: (args: any, invocation: any) => unknown; parameters?: unknown };

/** A remote session's handlers: each one the policy names answers a refused call itself, so that call never reaches the tool. */
export function guardRemoteToolHandlers<T extends PolicyTool>(tools: readonly T[]): T[] {
    return tools.map((tool) => {
        const handler = tool.handler;
        if (!REMOTE_TOOL_POLICY.has(tool.name) || typeof handler !== "function") return tool;
        return { ...tool, handler: async (args: any, invocation: any) => remoteToolRefusal(tool.name, args) ?? await handler(args, invocation) };
    });
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A tool's declaration without the arguments the policy refuses for it (`fromFile`, `toFile`, a skill's path, a sub-agent's workspace), so a remote
 * runtime is never offered them; its handler still refuses them. Only a JSON schema's `properties` and `required` change, on a copy: the tool, which
 * local sessions are declared too, is not touched.
 */
function withoutRefusedArguments<T extends PolicyTool>(tool: T): T {
    const rule = REMOTE_TOOL_POLICY.get(tool.name);
    const schema = tool.parameters;
    if (rule === undefined || rule === "exclude" || !isSchemaObject(schema) || !isSchemaObject(schema.properties)) return tool;
    const properties = schema.properties;
    if (!rule.some((arg) => Object.hasOwn(properties, arg))) return tool;
    return {
        ...tool,
        parameters: {
            ...schema,
            properties: Object.fromEntries(Object.entries(properties).filter(([arg]) => !rule.includes(arg))),
            ...(Array.isArray(schema.required) ? { required: schema.required.filter((arg) => !rule.includes(arg)) } : {}),
        },
    };
}

/** The tools a remote session is declared: none the policy excludes, the others without the arguments it refuses and with their handlers guarded. */
export function remoteSessionTools<T extends PolicyTool>(tools: readonly T[]): T[] {
    return guardRemoteToolHandlers(tools.filter((tool) => REMOTE_TOOL_POLICY.get(tool.name) !== "exclude").map(withoutRefusedArguments));
}
