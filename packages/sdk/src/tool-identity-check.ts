/**
 * WO-TOOL-DECL: the one decision every tool call passes before its handler runs, for every session.
 *
 * evaluateToolIdentity is pure over the trusted caller X (the session's stored identity) and the call's canonical
 * binding (its effective ToolIdentityDeclaration, chosen by the tool's actual origin). In order:
 *   1. an absent or unregistered caller, or an unresolved binding, fails closed with the lookup error;
 *   2. X must be in visibleTo ([] admits nobody, with no exception);
 *   3. runAs is resolved once: inherit (Y = X) or the declared identity, which must be registered. A listed caller runs
 *      as Y even when Y itself is not listed: admission is caller membership only.
 * No pair, reverse, transitive, global or name-only grant, and no fallback to another identity.
 *
 * guardToolIdentityHandlers wraps a session's handlers with it: a refusal is the failed tool result with its code and
 * message and nothing else runs (no handler, delegation, approval or credential); an admitted call's handler gets the
 * trusted callerIdentityId and runAsIdentityId in its invocation, never from the model's arguments.
 *
 * The calls PilotSwarm holds no handler for, Copilot CLI built-ins and MCP methods, are decided by
 * toolIdentityHookDecision and mcpPreCallDecision in the session's pre-tool hooks (session-manager.ts
 * withToolIdentityDeny), on every call. An MCP method is decided on its own (canonical server, exact wire name) row
 * (mcpToolIdentityDecision), with this same evaluator; a method without a row is MCP_TOOL_UNDECLARED for every caller.
 */
import {
    identityRegistry, isBuiltinToolDefinition, packageToolOrigin, mcpServerServes, mcpToolIdentityDeclaration, MCP_TOOL_UNDECLARED, sessionToolIdentityDeclaration,
    toolIdentityDeclaration,
    type EffectiveToolIdentityDeclaration,
} from "./identity-registry.js";
import { identityToolRefusal, IDENTITY_LOOKUP_UNAVAILABLE } from "./identity-sessions.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES } from "./builtin-tool-names.js";

export const TOOL_CALLER_DENIED = "TOOL_CALLER_DENIED";
export const TOOL_RUN_AS_DENIED = "TOOL_RUN_AS_DENIED";
/** A deployment or MCP binding without a declaration: no grant for any caller, the default identity included. */
export const TOOL_UNDECLARED = "TOOL_UNDECLARED";

export { MCP_TOOL_UNDECLARED };

export type ToolIdentityCheckCode = typeof TOOL_CALLER_DENIED | typeof TOOL_RUN_AS_DENIED | typeof TOOL_UNDECLARED
    | typeof MCP_TOOL_UNDECLARED | typeof IDENTITY_LOOKUP_UNAVAILABLE;

export type ToolIdentityCheckResult =
    | { readonly ok: true; readonly tool: string; readonly binding: string; readonly callerIdentityId: string; readonly runAsIdentityId: string }
    | {
        readonly ok: false; readonly code: ToolIdentityCheckCode; readonly message: string; readonly tool: string;
        readonly callerIdentityId: string | null; readonly runAsIdentityId?: string;
    };

export interface ToolIdentityCheckInput {
    /** The call's effective declaration (toolIdentityDeclaration / toolIdentityBinding); null when it cannot be resolved. */
    readonly binding: EffectiveToolIdentityDeclaration | null | undefined;
    /** True when the binding is null because the tool has no declaration (TOOL_UNDECLARED), not because it cannot be read. */
    readonly undeclared?: boolean;
    /** The trusted caller X from persisted session state; null when it cannot be established. */
    readonly callerIdentityId: string | null | undefined;
    /** The tool name for messages when the binding is unresolved. */
    readonly tool?: string;
}

const SESSION_IDENTITY_UNKNOWN = "The session identity could not be established.";

function lookupFailure(tool: string, callerIdentityId: string | null, message: string): ToolIdentityCheckResult {
    return Object.freeze({ ok: false, code: IDENTITY_LOOKUP_UNAVAILABLE, message, tool, callerIdentityId });
}

/** The pure visibleTo-then-run-as decision for one call. Never throws. */
export function evaluateToolIdentity(input: ToolIdentityCheckInput): ToolIdentityCheckResult {
    const binding = input?.binding ?? null;
    const tool = binding?.name ?? String(input?.tool ?? "");
    const raw = input?.callerIdentityId;
    const caller = typeof raw === "string" && raw !== "" ? raw : null;
    let registered = false;
    try { registered = caller !== null && Boolean(identityRegistry().get(caller)); } catch { registered = false; }
    if (!caller || !registered) return lookupFailure(tool, caller, SESSION_IDENTITY_UNKNOWN);
    if (!binding && input?.undeclared === true) {
        return Object.freeze({ ok: false, code: TOOL_UNDECLARED, tool, callerIdentityId: caller,
            message: `Tool '${tool}' has no identity declaration; nothing was called.` });
    }
    if (!binding) return lookupFailure(tool, caller, `Tool '${tool}' has no resolvable identity declaration.`);
    if (!binding.visibleTo.includes(caller)) {
        return Object.freeze({ ok: false, code: TOOL_CALLER_DENIED, tool, callerIdentityId: caller,
            message: `Identity '${caller}' cannot call '${tool}'.` });
    }
    const runAs = binding.runAs;
    const executor = runAs.kind === "inherit" ? caller : runAs.id;
    let executorRegistered = false;
    try { executorRegistered = Boolean(identityRegistry().get(executor)); } catch { executorRegistered = false; }
    if (!executorRegistered) return lookupFailure(tool, caller, `Tool '${tool}' runs as an identity that is not registered.`);
    return Object.freeze({ ok: true, tool, binding: binding.binding, callerIdentityId: caller, runAsIdentityId: executor });
}

/**
 * The effective declaration of a tool registered on a session, by its actual origin: a PilotSwarm-defined tool object is
 * "builtin:<name>" (visible to every configured identity unless overridden), any other handler is a deployment tool
 * "tool:<name>". A deployment tool without a declaration has none: null, and the guard refuses it (TOOL_UNDECLARED).
 * null too when the name cannot form a binding or the registry cannot be read.
 */
export function toolIdentityBinding(tool: { name?: unknown } | null | undefined,
    session?: SessionToolBindingView | null): EffectiveToolIdentityDeclaration | null {
    const name = typeof tool?.name === "string" ? tool.name : "";
    if (!name) return null;
    try {
        if (isBuiltinToolDefinition(tool)) return toolIdentityDeclaration(`builtin:${name}`);
        const mcp = mcpToolOrigin(tool);
        if (mcp) return sandboxMcpBinding(mcp);
        if (isSandboxTool(tool)) return toolIdentityDeclaration(`tool:${name}`) ?? sandboxToolBinding(name);
        // A package's tool is bound by its own origin: it never takes a deployment row by its name.
        const pkg = packageToolOrigin(tool);
        if (pkg) return toolIdentityDeclaration(`package:${pkg}/${name}`);
        // SESSION-TOOL-BIND (Security finding 1): a session's own tool takes only its session's live binding, never the
        // worker's global row of the same name, also after its binding was replaced, removed or ended.
        const origin = sessionToolOriginCheck(tool);
        if (origin) return origin() ? sessionToolIdentityDeclaration(name) : null;
        const declared = toolIdentityDeclaration(`tool:${name}`);
        if (declared) return declared;
        // SESSION-TOOL-BIND: a per-session application tool takes its "tool:" row only while this session's live binding
        // holds that name (and, where the object is known, that exact object), at the version the turn was built with.
        return session?.bound(name, tool ?? undefined) === true ? sessionToolIdentityDeclaration(name) : null;
    } catch {
        return null;
    }
}

/** The MCP method behind a tool PilotSwarm registers for it (a sandbox serves the method): server is the canonical id. */
export interface McpToolOrigin { readonly server: string; readonly tool: string }
const MCP_TOOL_ORIGIN = Symbol("pilotswarm.mcpToolOrigin");
const mcpToolOrigins = new WeakMap<object, McpToolOrigin>();

/** @internal A copy of a registered tool that takes the row of its MCP method, never a "tool:" row of its name. */
export function markMcpToolOrigin<T extends object>(tool: T, origin: McpToolOrigin): T {
    const token = Object.freeze({});
    mcpToolOrigins.set(token, Object.freeze({ server: origin.server, tool: origin.tool }));
    const copy = { ...tool } as T;
    Object.defineProperty(copy, MCP_TOOL_ORIGIN, { value: token, enumerable: true, configurable: false, writable: false });
    return copy;
}

function mcpToolOrigin(tool: unknown): McpToolOrigin | null {
    const token = tool && typeof tool === "object" ? (tool as Record<symbol, unknown>)[MCP_TOOL_ORIGIN] : undefined;
    return token && typeof token === "object" ? mcpToolOrigins.get(token) ?? null : null;
}

/**
 * The row of an MCP method that a sandbox serves. A package's server serves the default identity only, as on the worker, and a
 * method that runs as an owner-bound identity is for nobody: a sandbox holds no owner's token.
 */
function sandboxMcpBinding({ server, tool }: McpToolOrigin): EffectiveToolIdentityDeclaration | null {
    const row = mcpToolIdentityDeclaration(server, tool);
    if (!row) return null;
    const registry = identityRegistry();
    const visibleTo = row.visibleTo.filter((caller) => mcpServerServes(server, caller)
        && registry.get(row.runAs.kind === "inherit" ? caller : row.runAs.id)?.ownerBound === false);
    return Object.freeze({ ...row, visibleTo: Object.freeze(visibleTo) });
}

const SANDBOX_TOOL = Symbol("pilotswarm.sandboxTool");
const sandboxTools = new WeakSet<object>();

/** @internal A copy of a tool that only the image of a sandbox has: nothing on the worker runs for it. */
export function markSandboxTool<T extends object>(tool: T): T {
    const token = Object.freeze({});
    sandboxTools.add(token);
    const copy = { ...tool } as T;
    Object.defineProperty(copy, SANDBOX_TOOL, { value: token, enumerable: true, configurable: false, writable: false });
    return copy;
}

function isSandboxTool(tool: unknown): boolean {
    const token = tool && typeof tool === "object" ? (tool as Record<symbol, unknown>)[SANDBOX_TOOL] : undefined;
    return Boolean(token && typeof token === "object" && sandboxTools.has(token));
}

/**
 * A tool of the image has no deployment row, and needs none: it can do what the shell of the same sandbox can. It is for
 * every identity that can have a sandbox. A "tool:<name>" row of the deployment replaces this.
 */
function sandboxToolBinding(name: string): EffectiveToolIdentityDeclaration {
    const registry = identityRegistry();
    return Object.freeze({
        binding: `tool:${name}`, origin: "tool", name, runAs: Object.freeze({ kind: "inherit" }), source: "builtin",
        visibleTo: Object.freeze([...registry.ids()].filter((id) => registry.get(id)?.ownerBound === false)),
    }) as EffectiveToolIdentityDeclaration;
}

/** SESSION-TOOL-BIND (Security finding 1): the session origin of a session's own tool, carried through wrapping. */
const SESSION_TOOL_ORIGIN = Symbol("pilotswarm.sessionToolOrigin");
const sessionToolOrigins = new WeakMap<object, () => boolean>();

/**
 * @internal A per-session copy of one of the session's own application tools that carries its session origin: an
 * enumerable symbol (so it survives the {...tool} copies of later wrappers) whose value is an unforgeable token. The
 * shared tool object is never changed. `bound` decides every offer and call of the copy, live; the copy never takes
 * another row of its name.
 */
export function markSessionToolOrigin<T extends object>(tool: T, bound: () => boolean): T {
    const token = Object.freeze({});
    sessionToolOrigins.set(token, bound);
    const copy = { ...tool } as T;
    Object.defineProperty(copy, SESSION_TOOL_ORIGIN, { value: token, enumerable: true, configurable: false, writable: false });
    return copy;
}

/** @internal The live session-binding check of a tool markSessionToolOrigin marked, else null. */
export function sessionToolOriginCheck(tool: unknown): (() => boolean) | null {
    const token = tool && typeof tool === "object" ? (tool as Record<symbol, unknown>)[SESSION_TOOL_ORIGIN] : undefined;
    return token && typeof token === "object" ? sessionToolOrigins.get(token) ?? null : null;
}

/**
 * SESSION-TOOL-BIND: one session's live binding of its per-session application tools (SessionManager.setConfig). It is
 * held by the session, never by a tool object: two sessions sharing one tool object each check their own.
 */
export interface SessionToolBindingView {
    /**
     * True only while the session's binding is the one this view was taken from (no replacement, removal or session end
     * since) and it binds `name`; when `tool` is given, to that exact object.
     */
    bound(name: string, tool?: object): boolean;
}

const CLI_BUILTIN_NAMES: ReadonlySet<string> = new Set(COPILOT_CLI_BUILTIN_TOOL_NAMES);

/**
 * The effective declaration of a Copilot CLI built-in ("builtin:<name>"): its row (its override, else visible to every
 * configured identity), also before the worker validated the inventory. null for any other name, and when the registry
 * cannot be read (the hook decision then fails closed).
 */
export function cliBuiltinIdentityBinding(name: string): EffectiveToolIdentityDeclaration | null {
    if (typeof name !== "string" || !CLI_BUILTIN_NAMES.has(name)) return null;
    try {
        const declared = toolIdentityDeclaration(`builtin:${name}`);
        if (declared) return declared;
        const registry = identityRegistry();
        return Object.freeze({
            binding: `builtin:${name}`, origin: "builtin", name, visibleTo: Object.freeze([...registry.ids()]),
            runAs: Object.freeze({ kind: "exact", id: registry.defaultIdentity().id }), source: "builtin",
        }) as EffectiveToolIdentityDeclaration;
    } catch {
        return null;
    }
}

/** A refusal of an MCP call whose (server, method) pair has no row, or cannot be told apart from another. */
export function mcpToolUndeclared(server: string, tool: string, callerIdentityId: string | null | undefined, detail?: string): ToolIdentityCheckResult {
    const caller = typeof callerIdentityId === "string" && callerIdentityId !== "" ? callerIdentityId : null;
    return Object.freeze({
        ok: false, code: MCP_TOOL_UNDECLARED, tool, callerIdentityId: caller,
        message: `server ${server}, tool ${tool}${detail ? ` (${detail})` : ""}: no identity declaration for this MCP tool; nothing was called.`,
    });
}

export interface McpToolIdentityDecisionInput {
    /** The trusted canonical server id of the call's bound server (never a supplied argument or display alias). */
    readonly server: string;
    /** The exact wire method name (tools/call params.name). */
    readonly tool: string;
    /** The trusted caller X; null when it cannot be established. */
    readonly callerIdentityId: string | null | undefined;
}

/**
 * The decision for one MCP tools/call, on the current row of its exact (canonical server, wire name) pair, with the one
 * evaluator: X in visibleTo ([] admits nobody), Y = X for inherit or the declared id. A pair without a row is
 * MCP_TOOL_UNDECLARED, for the default identity too. Returns X and Y separately. Never throws, never acquires a token.
 */
export function mcpToolIdentityDecision(input: McpToolIdentityDecisionInput): ToolIdentityCheckResult {
    const server = typeof input?.server === "string" ? input.server : "";
    const tool = typeof input?.tool === "string" ? input.tool : "";
    const raw = input?.callerIdentityId;
    const caller = typeof raw === "string" && raw !== "" ? raw : null;
    let registered = false;
    try { registered = caller !== null && Boolean(identityRegistry().get(caller)); } catch { registered = false; }
    if (!caller || !registered) return lookupFailure(tool, caller, SESSION_IDENTITY_UNKNOWN);
    let binding: EffectiveToolIdentityDeclaration | null = null;
    try { binding = server && tool ? mcpToolIdentityDeclaration(server, tool) : null; } catch { binding = null; }
    if (!binding) return mcpToolUndeclared(server, tool, caller);
    const decision = evaluateToolIdentity({ binding, callerIdentityId: caller, tool });
    // A package's server serves the default identity only, whatever its row says (mcpServerMembers).
    if (decision.ok && !mcpServerServes(server, caller)) {
        return Object.freeze({ ok: false, code: TOOL_CALLER_DENIED, tool, callerIdentityId: caller,
            message: `Identity '${caller}' is not served by MCP server '${server}'.` });
    }
    return decision;
}

/** A session's MCP servers: CLI server name → trusted canonical server id (null: a server no row can be declared for). */
export type McpSessionServers = ReadonlyMap<string, string | null>;

/**
 * The (server, method) pair of a CLI tool name "<server>-<tool>", by exact match against the session's trusted servers
 * and their declared rows. No longest-prefix tie-break: a name no session server prefixes is not an MCP tool (none); a
 * name that matches exactly one declared pair is that pair; any other prefixed name (no declared pair, or more than one)
 * is refused as undeclared or ambiguous.
 */
export function mcpToolPairOf(toolName: string, servers: McpSessionServers | null | undefined):
    | { readonly kind: "none" }
    | { readonly kind: "pair"; readonly server: string; readonly canonical: string; readonly tool: string }
    | { readonly kind: "refused"; readonly server: string; readonly tool: string; readonly detail?: string } {
    const candidates: Array<{ server: string; canonical: string | null; tool: string }> = [];
    for (const [server, canonical] of servers ?? []) {
        if (typeof server !== "string" || server === "") continue;
        if (toolName.length > server.length + 1 && toolName.startsWith(`${server}-`)) {
            candidates.push({ server, canonical: typeof canonical === "string" && canonical !== "" ? canonical : null, tool: toolName.slice(server.length + 1) });
        }
    }
    if (!candidates.length) return { kind: "none" };
    const declared = candidates.filter((c) => {
        try { return c.canonical !== null && mcpToolIdentityDeclaration(c.canonical, c.tool) !== null; } catch { return false; }
    });
    // Exactly one declared pair: that pair (the pre-MCP hook checks the real server of the call again).
    if (declared.length === 1) return { kind: "pair", server: declared[0]!.server, canonical: declared[0]!.canonical!, tool: declared[0]!.tool };
    if (candidates.length === 1) return { kind: "refused", server: candidates[0]!.server, tool: candidates[0]!.tool };
    return {
        kind: "refused", server: candidates.map((c) => c.server).join("|"), tool: toolName,
        detail: declared.length ? "ambiguous: more than one session server could own this name" : "matches no declared pair",
    };
}

export interface ToolIdentityHookInput {
    /** The CLI's tool name of the call: a CLI built-in, "<server>-<tool>" for an MCP tool, or a PilotSwarm/deployment tool. */
    readonly toolName: unknown;
    /** The session's trusted MCP servers: CLI server name → canonical server id. */
    readonly mcpServers?: McpSessionServers | null;
    /** The tools this session holds a handler for (PilotSwarm and deployment tools): their handler guard decides them. */
    readonly sessionToolNames?: Iterable<string> | null;
    /** The trusted caller X (the root session's stored identity); null when it cannot be established. */
    readonly callerIdentityId: string | null | undefined;
}

/**
 * The pre-tool hook's decision for one call. A Copilot CLI built-in is decided on its "builtin:<name>" row; an MCP method
 * on its exact (canonical server, wire name) row, found by exact match against the session's trusted servers
 * (mcpToolPairOf): an undeclared or ambiguous "<server>-<tool>" name is MCP_TOOL_UNDECLARED. A tool the session holds a
 * handler for, and a name no session server prefixes, is not the hook's: null (PilotSwarm and deployment tools are
 * decided by guardToolIdentityHandlers around their handlers). Never throws.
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
    let pair: ReturnType<typeof mcpToolPairOf>;
    try { pair = mcpToolPairOf(toolName, input?.mcpServers); } catch { return mcpToolUndeclared("?", toolName, callerIdentityId); }
    if (pair.kind === "none") return null;
    if (pair.kind === "refused") return mcpToolUndeclared(pair.server, pair.tool, callerIdentityId, pair.detail);
    return mcpToolIdentityDecision({ server: pair.canonical, tool: pair.tool, callerIdentityId });
}

/**
 * The pre-MCP hook's decision: the reported server must be one of the session's trusted servers (by its CLI name), and
 * the tool name the runtime reports (the wire name, or "<server>-<tool>") must resolve to exactly one declared pair of it.
 */
export function mcpPreCallDecision(input: { serverName: unknown; toolName: unknown; mcpServers?: McpSessionServers | null;
    callerIdentityId: string | null | undefined }): ToolIdentityCheckResult {
    const serverName = typeof input?.serverName === "string" ? input.serverName : "";
    const toolName = typeof input?.toolName === "string" ? input.toolName : "";
    const canonical = serverName ? input?.mcpServers?.get(serverName) : undefined;
    if (!serverName || !toolName || typeof canonical !== "string" || canonical === "") {
        return mcpToolUndeclared(serverName || "?", toolName || "?", input?.callerIdentityId, serverName ? "not a server of this session" : undefined);
    }
    const names = [...new Set([toolName, ...(toolName.startsWith(`${serverName}-`) ? [toolName.slice(serverName.length + 1)] : [])])];
    const declared = names.filter((name) => { try { return mcpToolIdentityDeclaration(canonical, name) !== null; } catch { return false; } });
    if (declared.length !== 1) {
        return mcpToolUndeclared(serverName, toolName, input?.callerIdentityId, declared.length > 1 ? "ambiguous tool name" : undefined);
    }
    return mcpToolIdentityDecision({ server: canonical, tool: declared[0]!, callerIdentityId: input?.callerIdentityId });
}

/** The failed tool result of a refusal: its code and message only (no arguments, no provider detail). */
export function toolIdentityRefusal(result: Extract<ToolIdentityCheckResult, { ok: false }>) {
    return identityToolRefusal(result.code, result.message);
}

export interface ToolIdentityGuardOptions {
    /** The trusted caller X; resolved per call (callers cache it per session). */
    readonly resolveCaller: () => Promise<string | null>;
    /** SESSION-TOOL-BIND: the session's per-session tool binding, rechecked on every call. */
    readonly sessionTools?: SessionToolBindingView | null;
}

/**
 * Wrap every handler so the identity check runs first, on each call. Refused: the failed tool result, no handler.
 * Admitted: the handler gets { ...invocation, callerIdentityId, runAsIdentityId } from the decision.
 */
export function guardToolIdentityHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(
    tools: readonly T[], opts: ToolIdentityGuardOptions,
): T[] {
    // The dispatched handlers are wrapped copies of the composed tools, so a call rechecks the session's binding by name
    // at the version the turn was built with; the exact object was checked when the turn's tools were composed.
    const live = opts.sessionTools;
    const sessionTools: SessionToolBindingView | null = live ? { bound: (name) => live.bound(name) } : null;
    return tools.map((tool) => {
        const handler = tool?.handler;
        if (typeof handler !== "function") return tool;
        return {
            ...tool,
            handler: async (args: unknown, invocation?: Record<string, unknown>) => {
                const decision = await toolIdentityCallDecision(tool, { resolveCaller: opts.resolveCaller, sessionTools });
                if (!decision.ok) return toolIdentityRefusal(decision);
                return handler(args, { ...(invocation ?? {}), callerIdentityId: decision.callerIdentityId, runAsIdentityId: decision.runAsIdentityId });
            },
        };
    });
}

/** The decision for one call of a composed tool, on its current row. For a call that does not go through its handler, too. */
export async function toolIdentityCallDecision(tool: { name: string }, opts: ToolIdentityGuardOptions): Promise<ToolIdentityCheckResult> {
    let caller: string | null = null;
    try { caller = await opts.resolveCaller(); } catch { caller = null; }
    // Every session alike: a built-in is visible to every configured identity unless overridden; a deployment
    // tool without a declaration is refused for everyone (TOOL_UNDECLARED); a registry that cannot be read
    // fails closed.
    const binding = toolIdentityBinding(tool, opts.sessionTools);
    const undeclared = binding === null && !isBuiltinToolDefinition(tool) && registryReadable();
    return evaluateToolIdentity({ binding, callerIdentityId: caller, tool: tool.name, undeclared });
}

function registryReadable(): boolean {
    try { identityRegistry(); return true; } catch { return false; }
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
