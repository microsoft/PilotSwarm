/**
 * WO-TOOL-DECL: the one decision every tool call passes before its handler runs, for every session.
 *
 * evaluateToolIdentity is pure over the trusted caller X (the session's stored identity) and the call's canonical
 * binding (its effective ToolIdentityDeclaration, chosen by the tool's actual origin). In order:
 *   1. an absent or unregistered caller, or an unresolved binding, fails closed with the lookup error;
 *   2. X must be in callableFrom ([] admits nobody, with no exception);
 *   3. runAs is resolved once: none (no executor, credential-free), inherit (Y = X) or the declared identity;
 *   4. X = Y, or the binding's own explicit pair (X, Y) (a built-in's derived (X, default) included).
 * No reverse, transitive, global or name-only grant, and no fallback to another identity.
 *
 * guardToolIdentityHandlers wraps a session's handlers with it: a refusal is the failed tool result with its code and
 * message and nothing else runs (no handler, delegation, approval or credential); an admitted call's handler gets the
 * trusted callerIdentityId and runAsIdentityId in its invocation, never from the model's arguments.
 *
 * The calls PilotSwarm holds no handler for, Copilot CLI built-ins and MCP tools, are decided by
 * toolIdentityHookDecision in the session's pre-tool hooks (session-manager.ts withToolIdentityDeny), on every call.
 */
import {
    identityRegistry, isBuiltinToolDefinition, toolIdentityDeclaration, type EffectiveToolIdentityDeclaration,
} from "./identity-registry.js";
import { identityToolRefusal, IDENTITY_LOOKUP_UNAVAILABLE } from "./identity-sessions.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, COPILOT_CLI_DEFAULT_ONLY_TOOL_NAMES } from "./builtin-tool-names.js";
import { isIdentityFreeTool } from "./identity-tool-policy.js";

export const TOOL_CALLER_DENIED = "TOOL_CALLER_DENIED";
export const TOOL_RUN_AS_DENIED = "TOOL_RUN_AS_DENIED";

export type ToolIdentityCheckCode = typeof TOOL_CALLER_DENIED | typeof TOOL_RUN_AS_DENIED | typeof IDENTITY_LOOKUP_UNAVAILABLE;

export type ToolIdentityCheckResult =
    | { readonly ok: true; readonly tool: string; readonly binding: string; readonly callerIdentityId: string; readonly runAsIdentityId: string | null }
    | {
        readonly ok: false; readonly code: ToolIdentityCheckCode; readonly message: string; readonly tool: string;
        readonly callerIdentityId: string | null; readonly runAsIdentityId?: string;
    };

export interface ToolIdentityCheckInput {
    /** The call's effective declaration (toolIdentityDeclaration / toolIdentityBinding); null when it cannot be resolved. */
    readonly binding: EffectiveToolIdentityDeclaration | null | undefined;
    /** The trusted caller X from persisted session state; null when it cannot be established. */
    readonly callerIdentityId: string | null | undefined;
    /** The tool name for messages when the binding is unresolved. */
    readonly tool?: string;
}

const SESSION_IDENTITY_UNKNOWN = "The session identity could not be established.";

function lookupFailure(tool: string, callerIdentityId: string | null, message: string): ToolIdentityCheckResult {
    return Object.freeze({ ok: false, code: IDENTITY_LOOKUP_UNAVAILABLE, message, tool, callerIdentityId });
}

/** The pure caller-then-run-as decision for one call. Never throws. */
export function evaluateToolIdentity(input: ToolIdentityCheckInput): ToolIdentityCheckResult {
    const binding = input?.binding ?? null;
    const tool = binding?.name ?? String(input?.tool ?? "");
    const raw = input?.callerIdentityId;
    const caller = typeof raw === "string" && raw !== "" ? raw : null;
    let registered = false;
    try { registered = caller !== null && Boolean(identityRegistry().get(caller)); } catch { registered = false; }
    if (!caller || !registered) return lookupFailure(tool, caller, SESSION_IDENTITY_UNKNOWN);
    if (!binding) return lookupFailure(tool, caller, `Tool '${tool}' has no resolvable identity declaration.`);
    if (!binding.callableFrom.includes(caller)) {
        return Object.freeze({ ok: false, code: TOOL_CALLER_DENIED, tool, callerIdentityId: caller,
            message: `Identity '${caller}' cannot call '${tool}'.` });
    }
    const runAs = binding.runAs;
    if (runAs.kind === "none") return Object.freeze({ ok: true, tool, binding: binding.binding, callerIdentityId: caller, runAsIdentityId: null });
    const executor = runAs.kind === "inherit" ? caller : runAs.id;
    let executorRegistered = false;
    try { executorRegistered = Boolean(identityRegistry().get(executor)); } catch { executorRegistered = false; }
    if (!executorRegistered) return lookupFailure(tool, caller, `Tool '${tool}' runs as an identity that is not registered.`);
    const granted = executor === caller || binding.allowedPairs.some(([from, to]) => from === caller && to === executor);
    if (!granted) {
        return Object.freeze({ ok: false, code: TOOL_RUN_AS_DENIED, tool, callerIdentityId: caller, runAsIdentityId: executor,
            message: `Identity '${caller}' cannot run '${tool}' as '${executor}'.` });
    }
    return Object.freeze({ ok: true, tool, binding: binding.binding, callerIdentityId: caller, runAsIdentityId: executor });
}

/**
 * The effective declaration of a tool registered on a session, by its actual origin: a PilotSwarm-defined tool object is
 * "builtin:<name>", any other handler is a deployment tool "tool:<name>". A deployment tool registered on the session
 * without a declaration is a known binding with the declaration omitted: callable from and run as the default identity.
 * null when the name cannot form a binding.
 */
export function toolIdentityBinding(tool: { name?: unknown } | null | undefined): EffectiveToolIdentityDeclaration | null {
    const name = typeof tool?.name === "string" ? tool.name : "";
    if (!name) return null;
    try {
        if (isBuiltinToolDefinition(tool)) {
            const builtin = toolIdentityDeclaration(`builtin:${name}`);
            // An identity-free built-in (no credential, tree-local) without a toolScopeOverrides entry: every registered
            // identity may call it, and it runs as none. An override still replaces its callers.
            if (builtin && builtin.source === "builtin" && isIdentityFreeTool(name)) {
                return Object.freeze({
                    ...builtin, callableFrom: Object.freeze([...identityRegistry().ids()]), runAs: Object.freeze({ kind: "none" }),
                    allowedPairs: Object.freeze([]),
                }) as EffectiveToolIdentityDeclaration;
            }
            return builtin;
        }
        const declared = toolIdentityDeclaration(`tool:${name}`);
        if (declared) return declared;
        const defaultId = identityRegistry().defaultIdentity().id;
        return Object.freeze({
            binding: `tool:${name}`, origin: "tool", name, callableFrom: Object.freeze([defaultId]),
            runAs: Object.freeze({ kind: "exact", id: defaultId }), allowedPairs: Object.freeze([]), source: "omitted",
        }) as EffectiveToolIdentityDeclaration;
    } catch {
        return null;
    }
}

const CLI_BUILTIN_NAMES: ReadonlySet<string> = new Set([...COPILOT_CLI_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_DEFAULT_ONLY_TOOL_NAMES]);

/** A known binding with its declaration omitted: callable from and run as the default identity only. */
function defaultOnlyBinding(origin: "builtin" | "mcp", name: string): EffectiveToolIdentityDeclaration {
    const defaultId = identityRegistry().defaultIdentity().id;
    return Object.freeze({
        binding: `${origin}:${name}`, origin, name, callableFrom: Object.freeze([defaultId]),
        runAs: Object.freeze({ kind: "exact", id: defaultId }), allowedPairs: Object.freeze([]), source: "omitted",
    }) as EffectiveToolIdentityDeclaration;
}

/**
 * The effective declaration of a Copilot CLI built-in ("builtin:<name>"): its caller override, else callable from and
 * run as the default identity (also before the worker validated the inventory). null for any other name, and when the
 * registry cannot be read (the hook decision then fails closed).
 */
export function cliBuiltinIdentityBinding(name: string): EffectiveToolIdentityDeclaration | null {
    if (typeof name !== "string" || !CLI_BUILTIN_NAMES.has(name)) return null;
    let declared: EffectiveToolIdentityDeclaration | null = null;
    try { declared = toolIdentityDeclaration(`builtin:${name}`); } catch { declared = null; }
    try { return declared ?? defaultOnlyBinding("builtin", name); } catch { return null; }
}

/**
 * The effective declaration of an MCP server ("mcp:<server>"): its declaration, else (no declaration, or a name no
 * declaration can carry) callable from and run as the default identity only. null for an empty name, and when the
 * registry cannot be read (the decision then fails closed).
 */
export function mcpServerIdentityBinding(server: string): EffectiveToolIdentityDeclaration | null {
    if (typeof server !== "string" || server === "") return null;
    let declared: EffectiveToolIdentityDeclaration | null = null;
    try { declared = toolIdentityDeclaration(`mcp:${server}`); } catch { declared = null; }
    try { return declared ?? defaultOnlyBinding("mcp", server); } catch { return null; }
}

/** An MCP server's offered tool names; null, absent or containing "*" means it may offer any name. */
export type McpServerToolLists = Readonly<Record<string, readonly string[] | null | undefined>>;

/**
 * The server of an MCP tool name ("<server>-<tool>"). Without tool lists: the longest server name that prefixes it.
 * With them, two server names can overlap by prefix ("ado" and "ado-rest"), so a server counts only when it may offer
 * the rest of the name: exactly one such server is the answer; none or several leave the name to the exact MCP-call
 * hook (null), so a tool is never decided on another server's row.
 */
function mcpServerOfTool(toolName: string, servers: Iterable<string> | null | undefined, tools?: McpServerToolLists | null): string | null {
    const prefixed: string[] = [];
    for (const server of servers ?? []) {
        if (typeof server !== "string" || server === "") continue;
        if (toolName.length > server.length + 1 && toolName.startsWith(`${server}-`)) prefixed.push(server);
    }
    if (!tools) return prefixed.reduce<string | null>((found, server) => (found === null || server.length > found.length ? server : found), null);
    const offering = prefixed.filter((server) => {
        const list = Object.hasOwn(tools, server) ? tools[server] : undefined;
        return !Array.isArray(list) || list.includes("*") || list.includes(toolName.slice(server.length + 1));
    });
    return offering.length === 1 ? offering[0] : null;
}

export interface ToolIdentityHookInput {
    /** The CLI's tool name of the call: a CLI built-in, "<server>-<tool>" for an MCP tool, or a PilotSwarm/deployment tool. */
    readonly toolName: unknown;
    /** The session's MCP server names, to bind an MCP tool name to its server. */
    readonly mcpServerNames?: Iterable<string> | null;
    /** Each server's offered tool names, to tell servers whose names overlap by prefix apart (see mcpServerOfTool). */
    readonly mcpServerTools?: McpServerToolLists | null;
    /** The tools this session holds a handler for (PilotSwarm and deployment tools): their handler guard decides them. */
    readonly sessionToolNames?: Iterable<string> | null;
    /** The trusted caller X (the root session's stored identity); null when it cannot be established. */
    readonly callerIdentityId: string | null | undefined;
}

/**
 * The pre-tool hook's decision for one call. A Copilot CLI built-in is decided on its "builtin:<name>" row, an MCP tool on
 * its server's "mcp:<server>" row (the longest matching server name wins; with tool lists, the one server that offers the
 * tool, else none). A tool the session holds a handler for, and anything else, is not the hook's: null
 * (PilotSwarm and deployment tools are decided by guardToolIdentityHandlers around their handlers). Never throws.
 */
export function toolIdentityHookDecision(input: ToolIdentityHookInput): ToolIdentityCheckResult | null {
    const toolName = typeof input?.toolName === "string" ? input.toolName : "";
    if (!toolName) return null;
    const callerIdentityId = input?.callerIdentityId;
    if (CLI_BUILTIN_NAMES.has(toolName)) {
        return evaluateToolIdentity({ binding: cliBuiltinIdentityBinding(toolName), callerIdentityId, tool: toolName });
    }
    // A tool the session holds a handler for is not an MCP tool, even when its name starts with a server's name.
    try { if (input?.sessionToolNames && new Set(input.sessionToolNames).has(toolName)) return null; } catch { /* decided below */ }
    let server: string | null = null;
    try { server = mcpServerOfTool(toolName, input?.mcpServerNames, input?.mcpServerTools); } catch { server = null; }
    if (server === null) return null;
    return evaluateToolIdentity({ binding: mcpServerIdentityBinding(server), callerIdentityId, tool: toolName });
}

/** The failed tool result of a refusal: its code and message only (no arguments, no provider detail). */
export function toolIdentityRefusal(result: Extract<ToolIdentityCheckResult, { ok: false }>) {
    return identityToolRefusal(result.code, result.message);
}

export interface ToolIdentityGuardOptions {
    /** The trusted caller X; resolved per call (callers cache it per session). */
    readonly resolveCaller: () => Promise<string | null>;
}

/**
 * Wrap every handler so the identity check runs first, on each call. Refused: the failed tool result, no handler.
 * Admitted: the handler gets { ...invocation, callerIdentityId, runAsIdentityId } from the decision.
 */
export function guardToolIdentityHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(
    tools: readonly T[], opts: ToolIdentityGuardOptions,
): T[] {
    return tools.map((tool) => {
        const handler = tool?.handler;
        if (typeof handler !== "function") return tool;
        return {
            ...tool,
            handler: async (args: unknown, invocation?: Record<string, unknown>) => {
                let caller: string | null = null;
                try { caller = await opts.resolveCaller(); } catch { caller = null; }
                // Every session alike: an omitted built-in override or deployment declaration admits the default caller
                // only, and an unresolved binding fails closed. A deployment declares any other access explicitly.
                const binding = toolIdentityBinding(tool);
                const decision = evaluateToolIdentity({ binding, callerIdentityId: caller, tool: tool.name });
                if (!decision.ok) return toolIdentityRefusal(decision);
                return handler(args, { ...(invocation ?? {}), callerIdentityId: decision.callerIdentityId, runAsIdentityId: decision.runAsIdentityId });
            },
        };
    });
}

/** X when no session state can be read: the default identity when it is the only registered identity, else null. */
export function defaultOnlyCallerIdentity(): string | null {
    try {
        const registry = identityRegistry();
        const defaultId = registry.defaultIdentity().id;
        const ids = registry.ids();
        return ids.length === 1 && ids[0] === defaultId ? defaultId : null;
    } catch {
        return null;
    }
}
