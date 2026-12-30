/**
 * The one tool policy of an owner-bound (identity) session.
 *
 * An owner-bound session is offered the same tools as a regular session, in every context. Identity code changes only two
 * things, both decided here:
 *   1. the credential: toolCredentialClass(tool) says how a call runs —
 *        delegated:  through the token broker, as the signed-in user;
 *        tree-local: its normal handler (it holds no stamp credential and stays inside the session tree);
 *        setting:    its normal handler, only when the session's identity declares the feature for it
 *                    (canvasKv, canvasApps, facts in policy.features; see settingToolFlag()). Off: refused with
 *                    IDENTITY_TOOL_NOT_SUPPORTED (canvas) or IDENTITY_FACTS_DISABLED (facts). It holds no stamp credential,
 *                    but its data is shared beyond the tree, so the deployment decides. A script step never runs one (it has
 *                    no session);
 *        inference:  its normal handler, in the session tree: a model call through the provider-owned inference boundary
 *                    (decide). Admission, budget and the ledger stay in the tree; only the provider's own resolution and
 *                    send run at the boundary (runAtInferenceBoundary). Callers are still the deployment's
 *                    (toolScopeOverrides). A script step never runs one (it has no session);
 *        stamp:      refused with IDENTITY_USER_AUTH_UNAVAILABLE (it would act with a stamp credential or reach shared or
 *                    cross-tree data). A tool with no explicit class is stamp (fail closed).
 *   2. the deny list: IDENTITY_DENIED_TOOLS, each entry with its reason. A denied tool is not offered.
 *
 * Every assembly path (root, sub-agent and Workflow agent-step tool lists, the permission check, the handler guard and
 * the script-step router) reads identityToolPolicy / identityToolRoute. No other module may filter tools by identity.
 */
import { parseCapabilityRef, type CapabilitySource } from "./capability-catalog.js";
import { COPILOT_NATIVE_TOOL_NAMES, reservedPlatformToolNames } from "./reserved-tool-names.js";
import { identityRegistry, installBuiltinDefaultScope, installToolInventoryValidated, legacyToolSet, type LegacyToolSet } from "./identity-registry.js";

export type IdentityToolCredentialClass = "delegated" | "tree-local" | "setting" | "inference" | "shell" | "stamp";
export type IdentityToolPolicyContext = "root" | "sub-agent" | "workflow-agent-step" | "script-step";
export const IDENTITY_TOOL_CONTEXTS: readonly IdentityToolPolicyContext[] = Object.freeze(["root", "sub-agent", "workflow-agent-step", "script-step"]);

/**
 * The tree settings of one owner-bound session. A flag never changes which tools are offered; it changes only how a call runs.
 * facts, canvasKv and canvasApps come from the session's bound identity's declared policy (IdentitySettingFlag). They are
 * required, so every typed caller states them; a caller that leaves one out anyway (untyped code) gets off
 * (identitySettingFlag).
 */
export interface IdentityToolFlags {
    /** The tree's display-only canvases are available (the catalog reports identities). */
    canvas: boolean;
    /** The facts group (isIdentityFactsOffTool: facts, graph and skill search) runs: the identity declares facts "on". */
    facts: boolean;
    /** canvas_kv runs: the identity declares canvasKv. */
    canvasKv: boolean;
    /** publish_canvas_app and find_canvas_app run: the identity declares canvasApps. */
    canvasApps: boolean;
    /** The tree's own Workflows are available. */
    workflows: boolean;
    /** A trusted user-token delegate is attached to the delegated tools (without one, the entry point refuses them). */
    delegatedApp: boolean;
}

/** The flags that are declared identity features (policy.features facts, canvasKv, canvasApps). */
export type IdentitySettingFlag = "facts" | "canvasKv" | "canvasApps";

/**
 * One feature flag's value. Only an explicit true allows; anything else (false, missing or not a boolean) refuses, so a
 * caller that forgets the flag gets the most restrictive policy.
 */
export function identitySettingFlag(flags: Partial<Record<IdentitySettingFlag, unknown>> | null | undefined, key: IdentitySettingFlag): boolean {
    return flags?.[key] === true;
}

/** Refusal codes. Same values as in identity-sessions, the user-fetch module and the script sandbox; kept here so this module imports none of them. */
export const IDENTITY_POLICY_CODES = Object.freeze({
    notSupported: "IDENTITY_TOOL_NOT_SUPPORTED",
    userAuthUnavailable: "IDENTITY_USER_AUTH_UNAVAILABLE",
    factsDisabled: "IDENTITY_FACTS_DISABLED",
    sessionDenied: "IDENTITY_SESSION_DENIED",
    scriptToolDenied: "IDENTITY_TOOL_DENIED",
    rateLimited: "IDENTITY_RATE_LIMITED",
});

/**
 * Policy denials: tools that are not yet safe in an owner-bound session even though they hold no stamp credential, whatever
 * the deployment's settings. Not offered in any context; a call anyway refuses with IDENTITY_TOOL_NOT_SUPPORTED. Exit
 * criterion for removal: the tool keeps its state and its audience inside the signed-in user's own tree. Canvas KV,
 * canvas apps and facts are not here: they are deployment settings (class "setting", settingToolFlag()).
 */
export const IDENTITY_DENIED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
    publish_agent_package: "PilotSwarm package publishing shares content outside the tree",
    import_agent_package: "PilotSwarm package publishing shares content outside the tree",
    republish_agent_package_version: "PilotSwarm package publishing shares content outside the tree",
    pin_agent_package_version: "PilotSwarm package publishing shares content outside the tree",
    set_agent_package_enabled: "PilotSwarm package publishing shares content outside the tree",
    set_agent_package_scope: "PilotSwarm package publishing shares content outside the tree",
    delete_agent_package: "PilotSwarm package publishing shares content outside the tree",
    stage_agent_package_edit: "PilotSwarm package publishing shares content outside the tree",
    propose_agent_patch: "PilotSwarm package publishing shares content outside the tree",
    push_agent_package: "PilotSwarm package publishing shares content outside the tree",
});

const CANVAS_TOOLS = ["draw_canvas", "update_canvas", "read_canvas", "show_canvas"] as const;
const FACT_TOOLS = ["store_fact", "read_facts", "delete_fact"] as const;
const CANVAS_KV_TOOLS = ["canvas_kv"] as const;
const CANVAS_APP_TOOLS = ["publish_canvas_app", "find_canvas_app"] as const;
const WORKFLOW_TOOLS = ["enable_workflows", "spawn_workflow", "update_workflow", "read_workflow", "send_workflow_input",
    "workflow_definition", "complete_workflow_node", "child_workflows", "respond_session_request"] as const;

/**
 * Tools that hold no stamp credential and act only inside the session's own tree; their handlers keep them there.
 * set_session_model and list_available_models act on this session only; the per-user provider allowance governs them.
 */
const TREE_LOCAL_TOOLS: ReadonlySet<string> = new Set([
    "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "load_skill",
    "spawn_agent", "message_agent", "check_agents", "wait_for_agents", "complete_agent", "cancel_agent", "delete_agent",
    "stop_agent_turn", "read_agent_events",
    "context_health", "list_available_models", "set_session_model",
    // Requirement 16: reads this session's owner choices and its bound identity; no credential, no write.
    "list_logical_identities",
    // Capability discovery: reads this session's selections and the owner-visible catalog. No writes, no credential.
    "list_session_capabilities", "search_capabilities",
    // Selection of this session's own capabilities: each tool is decided by the manifest rule for the caller
    // (identityUsePackageRefusal) and each server by the session manager (only deployment servers whose identityContexts
    // list the session's exact bound identity).
    "use_package",
    // Session clones: local clone lifecycle stays inside the calling tree.
    "create_session_clone", "list_session_clones", "remove_session_clone",
    // Regeneration: regenerate_context acts on this session, regenerate_agent on a direct child only. The distiller's
    // pager reads only the archive the worker assigned to the calling distiller, in the same tree (distiller-tools.ts).
    "regenerate_context", "regenerate_agent", "read_transcript_page",
    ...CANVAS_TOOLS, ...WORKFLOW_TOOLS,
]);

/** Facts, graph and skill-search tools: the facts group. Names by prefix too, so a call to any of them is gated. */
const FACTS_GROUP_TOOLS: ReadonlySet<string> = new Set([...FACT_TOOLS, "bulk_store_facts", "search_skills", "manage_embedder"]);

export function isIdentityFactsOffTool(name: unknown): boolean {
    const tool = bareName(name);
    return tool.startsWith("facts_") || tool.startsWith("graph_") || FACTS_GROUP_TOOLS.has(tool);
}

/**
 * Tools of class "setting": each runs its normal handler only when its flag (the deployment's setting) is on. The facts
 * group is the named facts tools plus every platform facts_* and graph_* tool; an application tool with such a prefix is
 * not a platform tool, so it gets no class here (stamp, fail closed) and is still refused while facts are off.
 */
// This and stampTools are built on first use: reserved-tool-names.ts reaches this module through its own imports, so its
// names are not ready while the modules load.
let settingToolFlags: ReadonlyMap<string, "canvasKv" | "canvasApps" | "facts"> | null = null;
const settingToolFlag = (): ReadonlyMap<string, "canvasKv" | "canvasApps" | "facts"> => settingToolFlags ??= new Map([
    ...CANVAS_KV_TOOLS.map(name => [name, "canvasKv"] as const),
    ...CANVAS_APP_TOOLS.map(name => [name, "canvasApps"] as const),
    ...[...FACTS_GROUP_TOOLS, ...[...reservedPlatformToolNames()].filter(name => name.startsWith("facts_") || name.startsWith("graph_"))]
        .map(name => [name, "facts"] as const),
]);

/**
 * The Copilot CLI shell and file tools: ordinary built-ins in every session, owner-bound sessions included (no identity-only shell
 * exclusion; sandboxes will contain them). Their row's visibleTo still decides who sees and calls them. Being offered a
 * shell grants no credential: the service-credential refusal below still covers every other tool.
 */
const SHELL_TOOLS: ReadonlySet<string> = new Set([
    "bash", "read_bash", "write_bash", "stop_bash", "list_bash", "view", "create", "edit", "grep", "rg", "glob", "apply_patch",
]);

/** True for a Copilot CLI shell or file tool (SHELL_TOOLS). */
export function isShellTool(name: unknown): boolean {
    return SHELL_TOOLS.has(bareName(name));
}

/**
 * Model calls made through the provider-owned inference boundary (decision-call.ts). They hold no stamp credential in the
 * tree: the provider adapter resolves and sends at the boundary, after admission and the ledger claim in the tree.
 */
const INFERENCE_TOOLS: ReadonlySet<string> = new Set(["decide"]);

/**
 * Tools that act as the signed-in user through the broker. The SDK names none: a worker adds each tool that declares
 * `identityCredential: "user"` with registerDelegatedTool, and each that declares "stamp" with registerStampTool.
 */
const registeredDelegatedTools = new Set<string>();
const registeredStampTools = new Set<string>();

/**
 * Tools that use a stamp credential or reach shared or cross-tree data. Explicit so that the class coverage test can
 * tell a classified tool from a forgotten one; every other platform and CLI tool name is stamp too.
 */
let stampToolSet: ReadonlySet<string> | null = null;
const stampTools = (): ReadonlySet<string> => stampToolSet ??= new Set([
    // shared or cross-tree data
    "list_sessions", "send_session_message", "reply_session_message", "write_artifact", "read_artifact", "show_artifact", "list_artifacts",
    // capability and workspace services (stamp credentials)
    "load_agent_guidelines", "load_agent",
    "set_session_workspace", "get_session_workspace",
    // fleet, admin and management
    "ps_list_agents", "message_agent_session", "manage_agent_session", "create_agent_session", "list_all_sessions",
    "read_session_info", "read_user_stats",
    // CLI built-ins other than the shell and file tools
    ...COPILOT_NATIVE_TOOL_NAMES.filter(name => !SHELL_TOOLS.has(name)),
    // the rest of the platform namespace (facts and fleet stats, read_session_*, providers, features, motd, packages)
    ...[...reservedPlatformToolNames()].filter(name => !TREE_LOCAL_TOOLS.has(name) && !settingToolFlag().has(name) && !INFERENCE_TOOLS.has(name)),
]);

function bareName(name: unknown): string {
    return typeof name === "string" ? (name.startsWith("custom:") ? name.slice("custom:".length) : name) : "";
}

/** The explicit class of a tool, or null when it has none. */
export function explicitToolCredentialClass(name: unknown): IdentityToolCredentialClass | null {
    const tool = bareName(name);
    if (!tool) return null;
    if (registeredDelegatedTools.has(tool)) return "delegated";
    if (TREE_LOCAL_TOOLS.has(tool)) return "tree-local";
    if (settingToolFlag().has(tool)) return "setting";
    if (INFERENCE_TOOLS.has(tool)) return "inference";
    if (SHELL_TOOLS.has(tool)) return "shell";
    if (stampTools().has(tool) || registeredStampTools.has(tool) || Object.hasOwn(IDENTITY_DENIED_TOOLS, tool)) return "stamp";
    return null;
}

/** How a call to this tool runs in an owner-bound session. A tool with no explicit class is stamp (fail closed). */
export function toolCredentialClass(name: unknown): IdentityToolCredentialClass {
    return explicitToolCredentialClass(name) ?? "stamp";
}

/**
 * A worker registers a tool that declares `identityCredential: "user"`. Refused for any name that already has another
 * explicit class: a platform or stamp tool never becomes delegated.
 */
export function registerDelegatedTool(name: string): boolean {
    const current = explicitToolCredentialClass(name);
    if (current === "delegated") return true;
    if (current !== null) return false;
    registeredDelegatedTools.add(name);
    return true;
}

/**
 * A worker registers a tool that declares `identityCredential: "stamp"`: it uses the deployment's own credential, so an
 * owner-bound session refuses it. Refused for a name that is already delegated or tree-local.
 */
export function registerStampTool(name: string): boolean {
    const current = explicitToolCredentialClass(name);
    if (current === "stamp") return true;
    if (current !== null) return false;
    registeredStampTools.add(name);
    return true;
}

/** Every delegated tool this worker registered. */
export function delegatedToolNames(): string[] {
    return [...registeredDelegatedTools];
}

/**
 * The manifest decision for one capability tool in an owner-bound session (ASME-ATTACH): the tool object a source exports
 * under `name` (undefined when it exports none) is admitted, or refused with its code and standard text. The session
 * manager supplies it from the same evaluator as offers and calls, plus identityToolRunnable for attaching.
 */
export type IdentityCapabilityToolDecision = (name: string, tool: unknown) => { ok: true } | { ok: false; code: string; message: string };

/**
 * Whether a tool the caller's row admits also runs in this owner-bound context: its route runs it as the caller (tree-local,
 * setting or inference handler, or the delegated owner token). A stamp tool, a denied tool or a tool whose setting is
 * off is not runnable, so it is never attached.
 */
export function identityToolRunnable(name: unknown, context: IdentityToolPolicyContext, flags: IdentityToolFlags,
    callerIdentityId?: string | null): boolean {
    const route = identityToolRoute(name, context, flags, callerIdentityId);
    return route === "run" || route === "delegated";
}

/** Whether a tool the caller's row admits is offered (and so discoverable) in an owner-bound session: not on the deny list. */
export function identityToolOffered(name: unknown): boolean {
    return !isIdentityDeniedTool(name);
}

/**
 * The tool check of use_package in an owner-bound session (ASME-ATTACH): each named tool of the request's source is decided
 * by `decide`; the first refusal is returned and nothing is attached. A request without tools, a removal, or a malformed
 * request (refused later by the request validation) passes here. Which servers may be attached (deployment servers that
 * serve the "user" context) is decided where the deployment's server contexts are known, in the session manager.
 */
export function identityUsePackageRefusal(args: unknown, sources: readonly CapabilitySource[], decide: IdentityCapabilityToolDecision):
    { code: string; message: string } | null {
    const request = args && typeof args === "object" ? args as { action?: unknown; source_ref?: unknown; tools?: unknown } : {};
    if (request.action === "remove" || !Array.isArray(request.tools)) return null;
    let sourceId: string | null = null;
    try {
        const parsed = parseCapabilityRef(request.source_ref);
        if (parsed.k === "source") sourceId = parsed.s;
    } catch { sourceId = null; }
    const source = sources.find(candidate => candidate.id === sourceId);
    for (const name of request.tools) {
        if (typeof name !== "string") return null;
        const decision = decide(name, source?.tools.get(name));
        if (!decision.ok) return { code: decision.code, message: decision.message };
    }
    return null;
}

/**
 * An owner-bound session's view of the capability sources (ASME-ATTACH): each source keeps only the tools `visible` admits
 * (the same manifest decision as offers), its tool artifacts follow, and an agent artifact's tool list drops every tool a
 * source hides. Ids and revisions are unchanged, so a source_ref from discovery still resolves.
 */
export function identityDiscoverySources(sources: readonly CapabilitySource[], visible: (tool: unknown) => boolean): CapabilitySource[] {
    const hidden = new Set<string>();
    const shown = sources.map(source => {
        const kept = new Map([...source.tools].filter(([name, tool]) => {
            const ok = visible(tool);
            if (!ok) hidden.add(name);
            return ok;
        }));
        return { source, kept };
    });
    return shown.map(({ source, kept }) => ({
        ...source,
        tools: kept,
        artifacts: source.artifacts
            .filter(artifact => artifact.kind !== "tool" || kept.has(artifact.name))
            .map(artifact => Array.isArray(artifact.tools) ? { ...artifact, tools: artifact.tools.filter(name => !hidden.has(name)) } : artifact),
    }));
}

/** An owner-bound session's list of its own selections: a selected tool the caller may not see is not named. */
export function identityVisibleSelections<T extends { sourceId: string; tools: string[] }>(selections: readonly T[],
    sources: readonly CapabilitySource[], visible: (tool: unknown) => boolean): T[] {
    return selections.map(selection => {
        const source = sources.find(candidate => candidate.id === selection.sourceId);
        return { ...selection, tools: selection.tools.filter(name => {
            const tool = source?.tools.get(name);
            return tool !== undefined && visible(tool);
        }) };
    });
}

export function isIdentityDeniedTool(name: unknown): boolean {
    return Object.hasOwn(IDENTITY_DENIED_TOOLS, bareName(name));
}

export type IdentityToolRoute =
    | "run"
    | "delegated"
    | "refuse-denied"
    | "refuse-stamp"
    | "refuse-flag-canvas"
    | "refuse-flag-workflows"
    | "refuse-flag-facts"
    | "refuse-flag-canvas-kv"
    | "refuse-flag-canvas-apps"
    | "host-canvas"
    | "refuse-script-no-session";

/** Today's class decision for one name (the legacy contract's source, compiled once into frozen exact-name sets). */
function legacyClassRoute(tool: string): "refuse-denied" | "refuse-stamp" | null {
    if (isIdentityDeniedTool(tool)) return "refuse-denied";
    return toolCredentialClass(tool) === "stamp" ? "refuse-stamp" : null;
}

/**
 * 3a-2 (O3, BC12): the refusal a caller gets for a name before its exact-name row is checked. No credential class decides
 * at runtime: a legacy-restricted identity is held to its frozen exact-name set (today's allows and denials, compiled at
 * validation, ahead of any toolScopeOverrides); a declared identity or a legacy identity today's hub did not restrict gets
 * none (its rows decide). An unknown caller is refused. Without a caller (a pre-3a-2 call site) or without a validation in
 * this process, today's route applies unchanged.
 */
function callerToolRefusal(tool: string, callerIdentityId: string | null | undefined): "refuse-denied" | "refuse-stamp" | null {
    if (callerIdentityId === undefined) return legacyClassRoute(tool);
    let entry: ReturnType<ReturnType<typeof identityRegistry>["get"]> = null;
    try { entry = callerIdentityId ? identityRegistry().get(callerIdentityId) : null; } catch { entry = null; }
    if (!entry) return "refuse-stamp";
    if (!entry.legacyRestricted) return null;
    const set: LegacyToolSet | null | undefined = legacyToolSet(entry.id);
    if (!set) return legacyClassRoute(tool);
    if (set.denied.has(tool)) return "refuse-denied";
    // Owner-token tools stay provider behaviour (openIdentityOwnerTokenTool), also when registered after validation.
    return set.allowed.has(tool) || registeredDelegatedTools.has(tool) ? null : "refuse-stamp";
}

/**
 * How one call runs in this context with these flags, for the caller's exact identity (callerIdentityId: the session's
 * trusted caller; see callerToolRefusal).
 */
export function identityToolRoute(name: unknown, context: IdentityToolPolicyContext, flags: IdentityToolFlags,
    callerIdentityId?: string | null): IdentityToolRoute {
    const tool = bareName(name);
    const refusal = callerToolRefusal(tool, callerIdentityId);
    if (refusal === "refuse-denied") return "refuse-denied";
    // A setting that is off refuses with its own code in every context, before the class: the facts group by name or prefix.
    // A missing feature flag is off (identitySettingFlag).
    if (isIdentityFactsOffTool(tool) && !identitySettingFlag(flags, "facts")) return "refuse-flag-facts";
    if ((CANVAS_KV_TOOLS as readonly string[]).includes(tool) && !identitySettingFlag(flags, "canvasKv")) return "refuse-flag-canvas-kv";
    if ((CANVAS_APP_TOOLS as readonly string[]).includes(tool) && !identitySettingFlag(flags, "canvasApps")) return "refuse-flag-canvas-apps";
    if (refusal === "refuse-stamp") return "refuse-stamp";
    // Owner-token tools are provider behaviour: the one entry point (openIdentityOwnerTokenTool) refuses with
    // IDENTITY_SESSION_DENIED when no trusted delegate is attached.
    if (toolCredentialClass(tool) === "delegated") return "delegated";
    const canvas = (CANVAS_TOOLS as readonly string[]).includes(tool);
    if (context === "script-step") {
        // A script has no tool session: only the display-only canvases run, host-side. A setting tool whose setting is on
        // is refused here too (no session to run it in).
        return canvas && flags.canvas ? "host-canvas" : "refuse-script-no-session";
    }
    if (canvas && !flags.canvas) return "refuse-flag-canvas";
    if ((WORKFLOW_TOOLS as readonly string[]).includes(tool) && !flags.workflows) return "refuse-flag-workflows";
    // cls is tree-local, setting, inference or shell here; a setting tool's flag was checked above.
    return "run";
}

/**
 * The tools an owner-bound session is offered in this context: exactly what a regular session is offered (normalTools),
 * minus the caller's policy denials (a legacy-restricted identity: its frozen denied names; a declared identity: none,
 * its rows decide). The flags and the context change only the route of each call.
 */
export function identityToolPolicy(normalTools: Iterable<string>, _context: IdentityToolPolicyContext, _flags: IdentityToolFlags,
    callerIdentityId?: string | null): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const name of normalTools) {
        if (typeof name !== "string" || seen.has(name) || callerToolRefusal(bareName(name), callerIdentityId) === "refuse-denied") continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

/** Refusal code and text for a refused route. The text names only the tool: no argument, token or key is echoed. */
export function identityRouteRefusal(name: unknown, route: IdentityToolRoute): { code: string; message: string } | null {
    const tool = String(bareName(name)).replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || "unknown";
    switch (route) {
        case "refuse-flag-canvas-kv":
        case "refuse-flag-canvas-apps":
            return { code: IDENTITY_POLICY_CODES.notSupported, message: `Tool ${tool} is not available in this session: its identity does not `
                + "allow shared canvas data or canvas apps. Nothing was done. Next: use a regular session for them "
                + "(it uses the deployment's own credentials, not your sign-in)." };
        case "refuse-denied":
            return { code: IDENTITY_POLICY_CODES.notSupported, message: `Tool ${tool} is not available in an owner-bound session: `
                + `${IDENTITY_DENIED_TOOLS[tool]}. Nothing was done. Next: use a regular session for it (it uses the deployment's own credentials, not your sign-in).` };
        case "refuse-stamp":
            return { code: IDENTITY_POLICY_CODES.userAuthUnavailable, message: `Tool ${tool} cannot run with this identity: it would use a stamp credential `
                + "or reach data outside this session tree, and an owner-bound session never uses the deployment's own credentials. Nothing was done. "
                + "Next: use a regular session for it (it uses the deployment's own credentials, not your sign-in)." };
        case "refuse-flag-canvas":
            return { code: IDENTITY_POLICY_CODES.notSupported, message: `Tool ${tool} is not available in this owner-bound session: this `
                + "deployment does not offer canvases in owner-bound sessions, or cannot keep them inside the session tree. Nothing was done." };
        case "refuse-flag-workflows":
            return { code: IDENTITY_POLICY_CODES.notSupported, message: `Tool ${tool} is not available in this owner-bound session: this `
                + "deployment does not run Workflows in owner-bound sessions. Nothing was started. Next: use a regular session for Workflows (it uses the deployment's own credentials, not your sign-in)." };
        case "refuse-flag-facts":
            return { code: IDENTITY_POLICY_CODES.factsDisabled, message: `Tool ${tool} is not available in an identity session: facts, graph `
                + "and skill search are off." };
        case "refuse-script-no-session":
            return { code: IDENTITY_POLICY_CODES.scriptToolDenied, message: `tool ${tool} is not available to scripts in identity sessions yet` };
        default:
            return null;
    }
}

// 3a-2 (O1a): the reviewed default scope of each built-in. A built-in today's route refuses by policy or as a stamp tool
// is "limited" (the registry default and legacy identities; a declared identity only by an exact-name override).
installBuiltinDefaultScope((name) => legacyClassRoute(bareName(name)) === null ? "all" : "limited");

// 3a-2 (O3): at each startup validation, every legacy-restricted identity's frozen exact-name set, compiled once from
// today's route over the validated inventory (built-ins, deployment tools, package tools) and the CLI built-ins.
installToolInventoryValidated((inventory, legacyRestrictedIds) => {
    const names = new Set<string>([...inventory.builtins, ...inventory.tools, ...COPILOT_NATIVE_TOOL_NAMES,
        ...Object.values(inventory.packageTools).flat(), ...TREE_LOCAL_TOOLS, ...settingToolFlag().keys(),
        ...INFERENCE_TOOLS, ...SHELL_TOOLS, ...stampTools(), ...registeredStampTools, ...Object.keys(IDENTITY_DENIED_TOOLS)]);
    const allowed = new Set<string>();
    const denied = new Set<string>();
    for (const name of names) {
        const route = legacyClassRoute(name);
        if (route === null) allowed.add(name);
        else if (route === "refuse-denied") denied.add(name);
    }
    const set: LegacyToolSet = Object.freeze({ allowed: Object.freeze(allowed) as ReadonlySet<string>, denied: Object.freeze(denied) as ReadonlySet<string> });
    return new Map(legacyRestrictedIds.map((id) => [id, set]));
});
