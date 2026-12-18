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
 */
import {
    identityRegistry, isBuiltinToolDefinition, toolIdentityDeclaration, type EffectiveToolIdentityDeclaration,
} from "./identity-registry.js";
import { identityToolRefusal, IDENTITY_LOOKUP_UNAVAILABLE } from "./identity-sessions.js";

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
        if (isBuiltinToolDefinition(tool)) return toolIdentityDeclaration(`builtin:${name}`);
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

/**
 * Compatibility for an identity-restricted (Run-as-me) session: a binding nobody declared for it (a built-in without a
 * toolScopeOverrides entry, or a deployment tool without a declaration) is admitted for the caller here, and the
 * session's own identity tool allowlist (guardIdentitySessionToolHandlers), which runs after this check, decides it as
 * before. A built-in still runs as default through its derived pair; an undeclared deployment tool runs as the caller.
 * An explicit declaration or override is enforced as written.
 */
function restrictedSessionCompat(binding: EffectiveToolIdentityDeclaration, caller: string): EffectiveToolIdentityDeclaration {
    if (binding.source !== "builtin" && binding.source !== "omitted") return binding;
    if (binding.callableFrom.includes(caller)) return binding;
    const callableFrom = Object.freeze([...binding.callableFrom, caller]);
    if (binding.source === "omitted") return Object.freeze({ ...binding, callableFrom, runAs: Object.freeze({ kind: "inherit" as const }) });
    const executor = binding.runAs.kind === "exact" ? binding.runAs.id : caller;
    return Object.freeze({ ...binding, callableFrom,
        allowedPairs: Object.freeze([...binding.allowedPairs, Object.freeze([caller, executor] as const)]) });
}

/** The failed tool result of a refusal: its code and message only (no arguments, no provider detail). */
export function toolIdentityRefusal(result: Extract<ToolIdentityCheckResult, { ok: false }>) {
    return identityToolRefusal(result.code, result.message);
}

export interface ToolIdentityGuardOptions {
    /** The trusted caller X; resolved per call (callers cache it per session). */
    readonly resolveCaller: () => Promise<string | null>;
    /** An identity-restricted (Run-as-me) session: see restrictedSessionCompat. */
    readonly identityRestricted?: boolean;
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
                let binding = toolIdentityBinding(tool);
                if (binding && caller && opts.identityRestricted === true) binding = restrictedSessionCompat(binding, caller);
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
