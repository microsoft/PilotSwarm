/**
 * ToolsSandbox tool routing table, deterministic catalog digest & negotiation,
 * SDK v1/v2 managed tool declaration shaping, and unoverridable native-task /
 * durable-child placement inheritance.
 *
 * Provider-neutral: zero host-infrastructure concepts.
 * `{ kind: "null" }` (Worker) sessions always resolve to `mode: "direct"` so
 * their declarations, handlers, and cancellation stay completely unchanged.
 */
import crypto from "node:crypto";
import type { Tool, ToolResultObject } from "@github/copilot-sdk";
import {
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    canonicalizeJsonRfc8785,
    computeToolsSandboxCatalogDigest,
    isValidToolsSandboxIdentifier,
    stripUndefinedSchemaFields,
    type CatalogToolDescriptor,
    type ToolsSandboxBinding,
    type ToolsSandboxCatalog,
    type ToolsSandboxCatalogTool,
    type ToolsSandboxExecutionClass,
    type ToolsSandboxExecutorCapabilities,
    type ToolsSandboxManagedHandle,
    type ToolsSandboxManagedResult,
    type ToolsSandboxMode,
    type ToolsSandboxOs,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxSelection,
    type ToolsSandboxToolFamily,
} from "./tools-sandbox.js";
export {
    computeToolsSandboxCatalogDigest,
    type CatalogToolDescriptor,
    type ToolsSandboxExecutorCapabilities,
    type ToolsSandboxOs,
    type ToolsSandboxToolFamily,
} from "./tools-sandbox.js";
import type { CopilotSdkVersion } from "./copilot-sdk-version.js";
import { prepareToolsForSdkVersion, type PrepareToolsForSdkVersionOptions } from "./copilot-client.js";
import { COPILOT_NATIVE_TOOL_NAMES, reservedPlatformToolNames } from "./reserved-tool-names.js";
import { checkToolsSandboxToolOffer } from "./tools-sandbox-tool-definitions.js";
import { NATIVE_SUBAGENT_TOOLS, NATIVE_EXCLUDED_TOOLS } from "./native-subagents.js";
import { isCliToolResult } from "./tools-sandbox-call-end.js";
import { truncateUtf8, utf8Boundary } from "./shell-output-coalescer.js";

/**
 * Verified read-only native built-in tools that cannot modify managed checkouts
 * and therefore run with `executionClass: "read"` (no checkout writer lease)
 * UNLESS the provider explicitly marks `executionClass: "write"`.
 * Any built-in tool name outside this set ALWAYS defaults to `managed_write`
 * under `checkout_writer_leases` (even if the provider marks it `"read"`).
 */
export const VERIFIED_READ_ONLY_BUILT_IN_TOOLS: ReadonlySet<string> = new Set([
    "view",
    "glob",
    "grep",
    "rg",
    "list_bash",
    "read_bash",
    "list_powershell",
    "read_powershell",
    "semantic_code_search",
    "catalog_search",
]);

/**
 * PowerShell built-in tool names denied to native subagents on Windows
 * managed sandboxes (`resolveNativeTaskSandboxAccess` and `onPreToolUse`).
 */
export const POWERSHELL_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "powershell",
    "read_powershell",
    "stop_powershell",
    "list_powershell",
    "write_powershell",
]);

/**
 * Bash shell built-in tool names denied to native subagents on Windows
 * managed sandboxes (Windows native children receive no shell tools
 * even if a generic Windows provider offers bash to the parent).
 */
export const BASH_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "bash",
    "read_bash",
    "stop_bash",
    "list_bash",
]);

/**
 * Client-side native/control built-in tool names that a sandbox provider's
 * `builtInTools` offer may NEVER declare or hijack (rejected fail-closed with
 * `INVALID_INPUT`).
 */
export const PROTECTED_CLIENT_BUILTIN_NAMES: ReadonlySet<string> = new Set([
    "task",
    "skill",
    "read_agent",
    "write_agent",
    "list_agents",
    "extensions_manage",
    "extensions_reload",
    "multi_tool_use.parallel",
    "search_code_subagent",
    "run_dynamic_workflow",
    "dynamic_workflows_manage",
    "manage_schedule",
    "run_factory",
    "factories_manage",
]);

/**
 * Extra PowerShell built-in tool names that are absent from the Linux Copilot CLI
 * and must be added to exclusion candidates when `sandboxOs === "windows"`.
 */
export const WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "list_powershell",
    "write_powershell",
]);

/** Maximum UTF-8 byte size for a single canonicalized provider-supplied built-in tool descriptor. */
export const DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES = 16 * 1024;

/**
 * Complete set of known Copilot native built-in tool names across SDK versions
 * and model families. Used for defense-in-depth `builtin:<name>` exclusions and
 * native-task safeguards; NEVER used to supply or expand offered tools.
 */
export const MANAGED_KNOWN_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
    ...COPILOT_NATIVE_TOOL_NAMES,
    ...[...VERIFIED_READ_ONLY_BUILT_IN_TOOLS].filter((n) => !POWERSHELL_BUILT_IN_TOOL_NAMES.has(n)),
    ...NATIVE_SUBAGENT_TOOLS,
    ...NATIVE_EXCLUDED_TOOLS,
    "powershell",
    "read_powershell",
    "stop_powershell",
]);

/**
 * Derive the provider `toolFamily` selector strictly from readable Worker CLI
 * native built-in tool names (from `rpc.tools.list`, or from a session with the
 * model; never model-name heuristics):
 *  - `"codex"` iff `apply_patch` or `rg` is present AND `edit`, `create`, `grep`
 *    are all absent;
 *  - `"standard"` otherwise (standard, neutral, or mixed Worker inventory).
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla SelectWorkerToolFamily
export function selectToolsSandboxToolFamily(workerBuiltInNames: Iterable<string>): ToolsSandboxToolFamily {
    const names = new Set<string>();
    for (const raw of workerBuiltInNames) {
        if (typeof raw === "string" && raw.length > 0) names.add(raw);
    }
    const hasCodex = names.has("apply_patch") || names.has("rg");
    const hasStandard = names.has("edit") || names.has("create") || names.has("grep");
    if (hasCodex && !hasStandard) return "codex";
    return "standard";
}

/** A built-in tool of the Copilot CLI, on Linux or Windows. An image offers these only in `builtInTools`. */
export function isBuiltInToolName(name: string): boolean {
    return MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(name) || PROTECTED_CLIENT_BUILTIN_NAMES.has(name) || WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES.has(name);
}

/** The native task that never changes files, so it never gets a tool that runs as a writer. */
export const READ_ONLY_NATIVE_TASK = "swarm-explore";

/** The name of a method of an MCP server among the tools of a sandbox. */
export function sandboxMcpToolName(serverName: string, method: string): string {
    return method.includes("-") || method.includes("/") ? method.replace("/", "-") : `${serverName}-${method}`;
}

/** The names that a list of tools can use for one tool of an MCP server. */
export function mcpToolNames(serverName: string, toolName: string): string[] {
    const method = toolName.startsWith(`${serverName}-`) || toolName.startsWith(`${serverName}/`)
        ? toolName.slice(serverName.length + 1) : toolName;
    return [toolName, `${serverName}/${method}`];
}

/** True if a list of tools (a ceiling or an exclusion) names the tool, as `name` or `custom:name`. */
export function listNamesTool(list: ReadonlySet<string>, names: readonly string[]): boolean {
    return names.some((name) => list.has(name) || list.has(`custom:${name}`));
}

/** Managed-session-only trusted control tools for paging bounded output and cancelling active jobs. */
export const MANAGED_SANDBOX_READ_OUTPUT_TOOL = "tools_sandbox_read_output";
export const MANAGED_SANDBOX_CANCEL_CALL_TOOL = "tools_sandbox_cancel_call";

/**
 * Default UTF-8 byte budget for `catalog.tools` JSON at routing time
 * (leaves ~4 KiB headroom for authToken, member, and workspace inside a 16 KiB
 * pre-auth frame until the provider advertises a larger `maxCatalogBytes`).
 */
export const DEFAULT_TOOLS_SANDBOX_MAX_CATALOG_BYTES = 12 * 1024;

/** Single canonical schema used for both model declaration and catalog digest when a tool has no parameters. */
export const EMPTY_MANAGED_TOOL_SCHEMA: Readonly<{ type: "object"; properties: Readonly<Record<string, never>> }> = Object.freeze({
    type: "object",
    properties: Object.freeze({}),
});

const DIRECT_NULL_ROUTING_FINGERPRINT = crypto.createHash("sha256").update("direct:null", "utf8").digest("hex");

export interface ManagedMcpToolCandidate extends CatalogToolDescriptor {
    readonly serverName: string;
    readonly executionClass: ToolsSandboxExecutionClass;
}

export interface RegisteredToolCandidate {
    readonly name: string;
    /** `"sandbox"`: the agent lists the tool, and only the sandbox can have it. */
    readonly source: "registered" | "package" | "system" | "sandbox";
    /** Set on an admitted tool whose definition comes from `executorCapabilities.agentTools`. */
    readonly description?: string;
    readonly inputSchema?: unknown;
    readonly parameters?: unknown;
    /**
     * Explicit opt-in marking a registered or package tool as executable inside
     * the managed sandbox with a verified execution class. Unclassified
     * registered/package tools are refused on managed sessions before local
     * worker code is loaded.
     */
    readonly sandboxExecutionClass?: ToolsSandboxExecutionClass;
}

export interface ToolsSandboxSessionBindingView {
    readonly kind: "null" | "dedicated" | "shared";
    readonly sandboxId?: string | null;
    readonly allocationId?: string | null;
    readonly providerId?: string | null;
    readonly profileId?: string | null;
    readonly profileRevision?: string | null;
    readonly profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    readonly ownerId?: string | null;
    readonly lifetime?: ToolsSandboxMode | null;
    readonly membershipState?: "active" | "detaching" | "detached" | "revoked";
    readonly workspaceRef?: string | null;
    readonly workspaceRevision?: string | null;
    readonly trustPolicy?: string | null;
}

export type ToolsSandboxToolRoute =
    | { readonly route: "direct_worker" }
    | { readonly route: "system_worker" }
    | { readonly route: "managed_read"; readonly executionClass: "read" }
    | { readonly route: "managed_write"; readonly executionClass: "write" }
    | { readonly route: "refuse"; readonly reason: string };

export interface RefusedToolEntry {
    readonly name: string;
    readonly reason: string;
}

export interface MissingAgentTool {
    readonly name: string;
    /** `"absent"`: the sandbox does not have it. `"wrong_definition"`: the sandbox has it, but its definition cannot be used. */
    readonly reason: "absent" | "wrong_definition";
    /** True only if this worker has a tool of this name, so that a Worker session has it too. */
    readonly onWorker: boolean;
}

export interface BuildToolsSandboxRoutingTableInput {
    readonly binding: ToolsSandboxSessionBindingView;
    /**
     * Names-only list of Worker CLI native built-in tools (from `rpc.tools.list`)
     * used strictly for native exclusion candidates; NEVER supplies or adds tools.
     */
    readonly workerBuiltInNames?: Iterable<string>;
    readonly registeredTools: readonly RegisteredToolCandidate[];
    readonly systemToolNames: Iterable<string>;
    readonly mcpServers: Readonly<Record<string, any>>;
    readonly grants: {
        /** Null means no explicit allowlist cap; a Set restricts to those exact tool names. */
        readonly allowedTools: ReadonlySet<string> | null;
        /** Names that the session must not use, as `name` or `custom:name`. */
        readonly excludedTools?: ReadonlySet<string> | null;
        /**
         * The only sandbox tools that the session may use (its `tools` ceiling), as `name` or `custom:name`. Null: no limit.
         * It does not touch platform tools, which the caller limits when it declares them.
         */
        readonly sandboxToolLimit?: ReadonlySet<string> | null;
    };
    /** Platform names of this deployment that an image can never define, in addition to `reservedPlatformToolNames()`. */
    readonly reservedToolNames?: Iterable<string>;
    readonly executorCapabilities: ToolsSandboxExecutorCapabilities | null;
}

export interface ToolsSandboxRoutingTable {
    readonly mode: "direct" | "managed";
    readonly sandboxOs: ToolsSandboxOs;
    readonly builtInToolsVersion: string | null;
    readonly binding: ToolsSandboxSessionBindingView;
    readonly requiresSandboxAcquire: boolean;
    readonly requiresCallJournal: boolean;
    readonly supportsManagedScripts: boolean;
    readonly admittedManagedBuiltIns: readonly CatalogToolDescriptor[];
    readonly admittedManagedRegisteredTools: readonly RegisteredToolCandidate[];
    readonly admittedManagedMcpTools: readonly ManagedMcpToolCandidate[];
    readonly admittedSystemTools: readonly string[];
    readonly admittedMcpServers: readonly string[];
    /** Every known/offered native built-in tool NOT admitted to the sandbox (excluding `task`, gated separately). */
    readonly excludedBuiltInTools: readonly string[];
    readonly refusedTools: readonly RefusedToolEntry[];
    readonly refusedMcpServers: readonly RefusedToolEntry[];
    /** Tools that the agent lists and may use, but that this sandbox cannot run. */
    readonly missingAgentTools: readonly MissingAgentTool[];
    /** MCP servers of the agent that this sandbox does not have. A server whose tools the session must not use is not here. */
    readonly missingMcpServers: readonly string[];
    /** Exact UTF-16 sorted `{ name, inputSchema }` descriptors hashed into `catalogDigest`; empty for Worker (null). */
    readonly managedCatalogTools: readonly ToolsSandboxCatalogTool[];
    /** UTF-8 byte length of canonicalized `managedCatalogTools` JSON (0 for Worker/null). */
    readonly catalogToolsBytes: number;
    /** Effective catalog byte budget checked at routing time. */
    readonly maxCatalogBytes: number;
    readonly catalogDigest: string;
    readonly fingerprint: string;
    routeFor(toolName: string): ToolsSandboxToolRoute;
}

/**
 * Determine whether an MCP server configuration starts a local worker process
 * (stdio / local command). Remote HTTP/SSE servers are checked by grants and
 * executor policy separately; local stdio processes must never spawn on the
 * worker for a managed session.
 */
export function isLocalStdioMcpServer(config: unknown): boolean {
    if (!config || typeof config !== "object") return false;
    const rec = config as Record<string, unknown>;
    if (rec.type === "stdio" || rec.type === "local") return true;
    if (typeof rec.command === "string" && rec.command.trim().length > 0 && !rec.url) return true;
    return false;
}

/**
 * Build the per-turn tool routing table BEFORE registering tools, importing
 * executable packages, or starting local MCP servers.
 *
 * - `{ kind: "null" }`: returns `mode: "direct"` with zero filtering, acquire,
 *   proxy, or journal overhead.
 * - `{ kind: "dedicated" | "shared" }`: treats `executorCapabilities.builtInTools`
 *   as the sole authoritative native built-in offer (narrowed by session grants
 *   and any pinned `profileSnapshot.tools` ceiling; never expanded from Worker
 *   built-in names), keeps only explicit trusted `SystemToolsSandbox` control
 *   tools on the worker, routes approved remote tools, and refuses everything else.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla BuildManagedRoutingTable
export function buildToolsSandboxRoutingTable(
    input: BuildToolsSandboxRoutingTableInput,
): ToolsSandboxRoutingTable {
    if (!input.binding || typeof input.binding.kind !== "string") {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: "Session sandbox binding is missing or unreadable.",
        });
    }

    if (input.binding.kind === "null") {
        return {
            mode: "direct",
            sandboxOs: "linux",
            builtInToolsVersion: null,
            binding: input.binding,
            requiresSandboxAcquire: false,
            requiresCallJournal: false,
            supportsManagedScripts: false,
            admittedManagedBuiltIns: [],
            admittedManagedRegisteredTools: [],
            admittedManagedMcpTools: [],
            admittedSystemTools: [...input.systemToolNames],
            admittedMcpServers: Object.keys(input.mcpServers ?? {}),
            excludedBuiltInTools: [],
            refusedTools: [],
            refusedMcpServers: [],
            missingAgentTools: [],
            missingMcpServers: [],
            managedCatalogTools: [],
            catalogToolsBytes: 0,
            maxCatalogBytes: DEFAULT_TOOLS_SANDBOX_MAX_CATALOG_BYTES,
            catalogDigest: "",
            fingerprint: DIRECT_NULL_ROUTING_FINGERPRINT,
            routeFor: () => ({ route: "direct_worker" }),
        };
    }

    if (input.binding.membershipState && input.binding.membershipState !== "active") {
        throw new ToolsSandboxError({
            code: "SANDBOX_DETACHED",
            retryable: false,
            message: `Session sandbox membership is ${input.binding.membershipState}; managed execution is refused.`,
        });
    }

    const systemSet = new Set<string>(input.systemToolNames);
    const allowedSet = input.grants.allowedTools;
    const excludedSet = input.grants.excludedTools ?? null;
    const executorTools = new Set<string>(input.executorCapabilities?.tools ?? []);
    const executorMcp = new Set<string>(input.executorCapabilities?.mcpServers ?? []);
    const sandboxOs: ToolsSandboxOs = input.executorCapabilities?.sandboxOs === "windows" ? "windows" : "linux";
    const rawBuiltInToolsVersion = input.executorCapabilities?.builtInToolsVersion;
    const builtInToolsVersion: string | null = typeof rawBuiltInToolsVersion === "string" && rawBuiltInToolsVersion.trim().length > 0
        ? rawBuiltInToolsVersion.trim()
        : null;

    const isGranted = (name: string): boolean => {
        if (excludedSet?.has(name)) return false;
        if (allowedSet !== null && !allowedSet.has(name)) return false;
        return true;
    };

    // Whether the session may use a sandbox tool. An exclusion of any of its names counts; so does a limit that names one.
    const toolLimit = input.grants.sandboxToolLimit ?? null;
    const mayUse = (...names: string[]): boolean =>
        !(excludedSet && listNamesTool(excludedSet, names))
        && (allowedSet === null || names.some((name) => allowedSet.has(name)))
        && (toolLimit === null || listNamesTool(toolLimit, names));
    // An image never defines a tool of the platform, also when this turn does not declare that tool.
    const reservedNames = reservedPlatformToolNames(input.reservedToolNames ?? []);

    const routes = new Map<string, ToolsSandboxToolRoute>();
    const admittedManagedBuiltIns: CatalogToolDescriptor[] = [];
    const admittedManagedRegisteredTools: RegisteredToolCandidate[] = [];
    const admittedSystemTools: string[] = [];
    const refusedTools: RefusedToolEntry[] = [];

    // 1. SystemToolsSandbox allowlisted control tools stay on the worker.
    for (const name of systemSet) {
        if (!isGranted(name)) {
            routes.set(name, { route: "refuse", reason: `System tool "${name}" is not granted to this session.` });
            continue;
        }
        routes.set(name, { route: "system_worker" });
        admittedSystemTools.push(name);
    }

    // 2. Native built-ins: provider-owned `executorCapabilities.builtInTools` is the
    //    SOLE authoritative source of built-in tool definitions (for BOTH Linux and
    //    Windows). Explicit `[]` or absent (`undefined`) admits zero built-ins;
    //    Worker CLI names NEVER supply or synthesize a tool.
    //    Narrowing applies session grants and any pinned `profileSnapshot.tools`
    //    ceiling. Execution class defaults to `write` (checkout writer lease) unless
    //    the name is in `VERIFIED_READ_ONLY_BUILT_IN_TOOLS` AND not marked `"write"`.
    const offeredByName = new Map<string, CatalogToolDescriptor>();
    const rawProviderBuiltIns = input.executorCapabilities?.builtInTools;
    if (rawProviderBuiltIns !== undefined) {
        if (!Array.isArray(rawProviderBuiltIns)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "executorCapabilities.builtInTools must be an array of tool descriptors when supplied.",
            });
        }
        for (const desc of rawProviderBuiltIns) {
            if (!desc || typeof desc !== "object" || Array.isArray(desc) || typeof desc.name !== "string" || desc.name.length === 0) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "executorCapabilities.builtInTools contains a malformed descriptor without a valid string name.",
                });
            }
            const name = desc.name;
            if (offeredByName.has(name)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools contains duplicate tool definition "${name}".`,
                });
            }
            if (!isValidToolsSandboxIdentifier(name)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" is not a valid ToolsSandbox identifier.`,
                });
            }
            if (systemSet.has(name) || PROTECTED_CLIENT_BUILTIN_NAMES.has(name)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" collides with a system or protected client tool.`,
                });
            }
            if (!executorTools.has(name)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" is not present in executorCapabilities.tools.`,
                });
            }
            if (desc.description !== undefined && typeof desc.description !== "string") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" has a non-string description.`,
                });
            }
            if (desc.executionClass !== undefined && desc.executionClass !== "read" && desc.executionClass !== "write") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" has invalid executionClass "${String(desc.executionClass)}".`,
                });
            }
            const rawSchema = desc.inputSchema !== undefined ? desc.inputSchema : desc.parameters;
            if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" must provide a plain JSON Schema object.`,
                });
            }
            const normalizedSchema = stripUndefinedSchemaFields(rawSchema);
            const normalizedDesc: CatalogToolDescriptor = {
                name,
                ...(desc.description !== undefined ? { description: desc.description } : {}),
                inputSchema: normalizedSchema,
                ...(desc.executionClass !== undefined ? { executionClass: desc.executionClass } : {}),
            };
            const descBytes = Buffer.byteLength(canonicalizeJsonRfc8785(normalizedDesc), "utf8");
            if (descBytes > DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `executorCapabilities.builtInTools tool "${name}" (${descBytes} bytes) exceeds maximum descriptor size (${DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES} bytes).`,
                    details: { name, descBytes, maxBytes: DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES },
                });
            }
            offeredByName.set(name, normalizedDesc);
        }

        // Single-family invariant (both Linux and Windows): one offer may never mix
        // Standard markers (`edit`/`create`/`grep`) with Codex markers (`apply_patch`/`rg`).
        const hasStandardFamily = offeredByName.has("edit")
            || offeredByName.has("create")
            || offeredByName.has("grep");
        const hasCodexFamily = offeredByName.has("apply_patch")
            || offeredByName.has("rg");
        if (hasStandardFamily && hasCodexFamily) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Managed sandbox builtInTools offer mixes incompatible model tool families (edit/create/grep with apply_patch/rg).",
            });
        }
    }

    const pinnedToolsCeiling: ReadonlySet<string> | null = Array.isArray(input.binding.profileSnapshot?.tools)
        ? new Set(input.binding.profileSnapshot!.tools.map((t) => String(t).trim()).filter((t) => t.length > 0))
        : null;

    for (const [name, desc] of offeredByName.entries()) {
        if (systemSet.has(name)) continue;
        if (!mayUse(name)) {
            routes.set(name, { route: "refuse", reason: `Built-in tool "${name}" is outside session grants.` });
            continue;
        }
        if (pinnedToolsCeiling !== null && !pinnedToolsCeiling.has(name)) {
            const reason = `Built-in tool "${name}" exceeds the pinned sandbox snapshot tool ceiling.`;
            routes.set(name, { route: "refuse", reason });
            refusedTools.push({ name, reason });
            continue;
        }
        const effectiveClass: ToolsSandboxExecutionClass =
            VERIFIED_READ_ONLY_BUILT_IN_TOOLS.has(name) && desc.executionClass !== "write"
                ? "read"
                : "write";
        const routedDesc: CatalogToolDescriptor = {
            ...desc,
            executionClass: effectiveClass,
        };
        if (effectiveClass === "read") {
            routes.set(name, { route: "managed_read", executionClass: "read" });
        } else {
            routes.set(name, { route: "managed_write", executionClass: "write" });
        }
        admittedManagedBuiltIns.push(routedDesc);
    }

    // 3. Agent tools. The definition of a tool that the sandbox itself has replaces the one of the worker. Without such a
    //    definition, a registered or package tool needs its own opt-in, or it is refused BEFORE local code is loaded.
    const offer = checkToolsSandboxToolOffer(input.executorCapabilities);
    const isPlatformName = (name: string): boolean => reservedNames.has(name) || systemSet.has(name)
        || offeredByName.has(name) || isBuiltInToolName(name);
    const agentToolsByName = new Map<string, CatalogToolDescriptor>();
    for (const desc of offer.agentTools) {
        if (isPlatformName(desc.name)) continue;
        agentToolsByName.set(desc.name, { ...desc, inputSchema: stripUndefinedSchemaFields(desc.inputSchema ?? desc.parameters) });
    }
    const wrongAgentTools = new Map(offer.problems.filter(({ server }) => server === undefined).map(({ name, reason }) => [name, reason]));

    const missingAgentTools: MissingAgentTool[] = [];
    const addMissing = (candidate: RegisteredToolCandidate, reason: MissingAgentTool["reason"] = "absent"): void => {
        if (isPlatformName(candidate.name)) return;
        missingAgentTools.push({ name: candidate.name, reason, onWorker: candidate.source !== "sandbox" });
    };
    for (const candidate of input.registeredTools) {
        const name = candidate.name;
        if (systemSet.has(name)) continue;
        // A package brings its own code, so a tool of the image with the same name is not the tool that the agent asks for.
        const sandboxTool = candidate.source === "package" ? undefined : agentToolsByName.get(name);
        const wrongDefinition = candidate.source === "package" ? undefined : wrongAgentTools.get(name);
        // Only the agent's list names this tool, and the sandbox does not have it: there is no code to refuse.
        if (candidate.source === "sandbox" && !sandboxTool && !wrongDefinition) {
            if (isValidToolsSandboxIdentifier(name) && mayUse(name)) addMissing(candidate);
            continue;
        }
        // Never admit a registered/package tool whose name collides with an already-routed built-in.
        if (routes.has(name)) {
            const reason = `Registered ${candidate.source} tool "${name}" collides with an already-routed tool and was not admitted twice.`;
            refusedTools.push({ name, reason });
            continue;
        }
        // Refuse tool names outside TOOLS_SANDBOX_IDENTIFIER_RE at routing time so one bad name cannot poison every acquire.
        if (!isValidToolsSandboxIdentifier(name)) {
            const reason = `Tool "${name}" is not a valid ToolsSandbox identifier and cannot be admitted into the managed catalog.`;
            routes.set(name, { route: "refuse", reason });
            refusedTools.push({ name, reason });
            continue;
        }
        if (!mayUse(name)) {
            const reason = `Tool "${name}" is outside session grants.`;
            routes.set(name, { route: "refuse", reason });
            refusedTools.push({ name, reason });
            continue;
        }
        if (wrongDefinition) {
            const reason = `Tool "${name}" of the sandbox ${wrongDefinition}.`;
            routes.set(name, { route: "refuse", reason });
            refusedTools.push({ name, reason });
            addMissing(candidate, "wrong_definition");
            continue;
        }
        if (sandboxTool) {
            // The stricter class wins: only a tool that nobody marks as a writer runs without the checkout writer lease.
            const executionClass: ToolsSandboxExecutionClass =
                sandboxTool.executionClass === "read" && candidate.sandboxExecutionClass !== "write" ? "read" : "write";
            routes.set(name, executionClass === "read"
                ? { route: "managed_read", executionClass }
                : { route: "managed_write", executionClass });
            admittedManagedRegisteredTools.push({
                name,
                source: candidate.source,
                description: sandboxTool.description ?? `Sandbox tool ${name}`,
                inputSchema: sandboxTool.inputSchema,
                sandboxExecutionClass: executionClass,
            });
            continue;
        }
        if (pinnedToolsCeiling !== null && !pinnedToolsCeiling.has(name)) {
            const reason = `Tool "${name}" exceeds the pinned sandbox snapshot tool ceiling.`;
            routes.set(name, { route: "refuse", reason });
            refusedTools.push({ name, reason });
            addMissing(candidate);
            continue;
        }
        if (candidate.sandboxExecutionClass && executorTools.has(name)) {
            const route: ToolsSandboxToolRoute = candidate.sandboxExecutionClass === "read"
                ? { route: "managed_read", executionClass: "read" }
                : { route: "managed_write", executionClass: "write" };
            routes.set(name, route);
            admittedManagedRegisteredTools.push(candidate);
        } else {
            const reason = candidate.sandboxExecutionClass
                ? `Tool "${name}" is not available in the pinned sandbox profile executor.`
                : `Unclassified ${candidate.source} tool "${name}" cannot execute on the worker in a managed sandbox session.`;
            routes.set(name, { route: "refuse", reason });
            refusedTools.push({ name, reason });
            addMissing(candidate);
        }
    }

    // 4. MCP servers: NEVER started by the CLI on the worker for a managed session.
    //    Admitted servers are exposed strictly as dispatcher-proxied managed tools
    //    using concrete descriptors from executorCapabilities.mcpTools or an explicit
    //    non-wildcard cfg.tools allowlist. Wildcard servers without sandbox-provided
    //    descriptors are refused before anything starts.
    const admittedMcpServers: string[] = [];
    const admittedManagedMcpTools: ManagedMcpToolCandidate[] = [];
    const refusedMcpServers: RefusedToolEntry[] = [];
    const missingMcpServers: string[] = [];
    const executorMcpToolsMap = offer.mcpTools;
    for (const [serverName, cfg] of Object.entries(input.mcpServers ?? {})) {
        const cfgTools = Array.isArray((cfg as any)?.tools)
            ? ((cfg as any).tools as unknown[]).filter((t): t is string => typeof t === "string" && t.length > 0)
            : [];
        const cfgAllowsAll = cfgTools.length === 0 || cfgTools.includes("*");
        const cfgExplicitSet = new Set(cfgTools.filter((t) => t !== "*"));
        const explicitToolName = (method: string) => sandboxMcpToolName(serverName, method);
        // With a wildcard, the names of an absent server are not known: a ceiling then counts if it names any tool of it.
        const mayUseServer = cfgAllowsAll
            ? toolLimit === null || [...toolLimit].map((name) => name.replace(/^custom:/, ""))
                .some((name) => name === serverName || name.startsWith(`${serverName}-`) || name.startsWith(`${serverName}/`))
            : [...cfgExplicitSet].some((method) => mayUse(...mcpToolNames(serverName, explicitToolName(method))));
        if (!executorMcp.has(serverName)) {
            if (mayUseServer) missingMcpServers.push(serverName);
            refusedMcpServers.push({
                name: serverName,
                reason: isLocalStdioMcpServer(cfg)
                    ? `Local MCP server "${serverName}" is not supported by the pinned sandbox executor and will not run on the worker.`
                    : `MCP server "${serverName}" is not admitted by the pinned sandbox executor.`,
            });
            continue;
        }
        const rawProvided = Array.isArray(executorMcpToolsMap[serverName])
            ? executorMcpToolsMap[serverName]
            : null;

        // The server has a tool that the agent asks for, but the tool is excluded or wrong. So the server is not missing.
        let hasAskedTool = false;
        /** The agent asks for this tool of the server and may use it. */
        const mayUseTool = (toolName: string): boolean => {
            const names = mcpToolNames(serverName, toolName);
            const method = names[1].slice(serverName.length + 1);
            if (!cfgAllowsAll && !cfgExplicitSet.has(toolName) && !cfgExplicitSet.has(method)) return false;
            hasAskedTool = true;
            return mayUse(...names);
        };
        const refuseWrongTool = (name: string, reason: string): void => {
            refusedTools.push({ name, reason });
            // The full name, because the short one can be a platform tool that the agent does have.
            const shown = isPlatformName(name) ? mcpToolNames(serverName, name)[1] : name;
            if (!routes.has(shown)) missingAgentTools.push({ name: shown, reason: "wrong_definition", onWorker: false });
        };
        for (const { name, server, reason: problem } of offer.problems) {
            if (server === serverName && mayUseTool(name)) refuseWrongTool(name, `MCP tool "${name}" from server "${serverName}" ${problem}.`);
        }

        const resolvedTools: ManagedMcpToolCandidate[] = [];
        const seenInServer = new Set<string>();
        if (rawProvided && rawProvided.length > 0) {
            for (const desc of rawProvided) {
                if (!desc || typeof desc.name !== "string" || desc.name.length === 0) continue;
                const toolName = desc.name;
                if (!mayUseTool(toolName)) continue;
                if (seenInServer.has(toolName)) continue;
                if (isPlatformName(toolName)) {
                    refuseWrongTool(toolName, `MCP tool "${toolName}" from server "${serverName}" has the name of a platform or built-in tool.`);
                    continue;
                }
                if (routes.has(toolName)) {
                    refusedTools.push({
                        name: toolName,
                        reason: `MCP tool "${toolName}" from server "${serverName}" collides with an already-routed or system tool and was not admitted twice.`,
                    });
                    continue;
                }
                // Refuse MCP tool names outside TOOLS_SANDBOX_IDENTIFIER_RE individually.
                if (!isValidToolsSandboxIdentifier(toolName)) {
                    const reason = `MCP tool "${toolName}" is not a valid ToolsSandbox identifier and cannot be admitted into the managed catalog.`;
                    routes.set(toolName, { route: "refuse", reason });
                    refusedTools.push({ name: toolName, reason });
                    continue;
                }
                seenInServer.add(toolName);
                const execClass: ToolsSandboxExecutionClass = desc.executionClass === "read" ? "read" : "write";
                resolvedTools.push({
                    name: toolName,
                    description: desc.description ?? `Managed sandbox MCP tool ${toolName}`,
                    inputSchema: desc.inputSchema !== undefined && desc.inputSchema !== null
                        ? desc.inputSchema
                        : (desc.parameters !== undefined && desc.parameters !== null ? desc.parameters : EMPTY_MANAGED_TOOL_SCHEMA),
                    serverName,
                    executionClass: execClass,
                });
            }
        } else if (!input.executorCapabilities?.mcpTools?.[serverName]?.length && !cfgAllowsAll && cfgExplicitSet.size > 0) {
            for (const method of cfgExplicitSet) {
                const toolName = explicitToolName(method);
                if (!mayUse(...mcpToolNames(serverName, toolName))) continue;
                if (seenInServer.has(toolName)) continue;
                if (isPlatformName(toolName) || routes.has(toolName)) {
                    refusedTools.push({
                        name: toolName,
                        reason: `MCP tool "${toolName}" from server "${serverName}" collides with an already-routed or system tool and was not admitted twice.`,
                    });
                    continue;
                }
                // Refuse explicit MCP method names whose normalized toolName still fails the identifier rule (e.g. 'a/b/c' -> 'a-b/c').
                if (!isValidToolsSandboxIdentifier(toolName)) {
                    const reason = `MCP tool "${toolName}" (from "${method}") is not a valid ToolsSandbox identifier and cannot be admitted into the managed catalog.`;
                    routes.set(toolName, { route: "refuse", reason });
                    refusedTools.push({ name: toolName, reason });
                    continue;
                }
                seenInServer.add(toolName);
                resolvedTools.push({
                    name: toolName,
                    description: `Managed sandbox MCP tool ${serverName}/${method}`,
                    inputSchema: EMPTY_MANAGED_TOOL_SCHEMA,
                    serverName,
                    executionClass: "write",
                });
            }
        }

        if (resolvedTools.length === 0) {
            if (mayUseServer && !hasAskedTool) missingMcpServers.push(serverName);
            refusedMcpServers.push({
                name: serverName,
                reason: `MCP server "${serverName}" has no sandbox-enumerated tool descriptors and cannot be started on the worker.`,
            });
            continue;
        }

        admittedMcpServers.push(serverName);
        for (const mcpTool of resolvedTools) {
            routes.set(mcpTool.name, mcpTool.executionClass === "read"
                ? { route: "managed_read", executionClass: "read" }
                : { route: "managed_write", executionClass: "write" });
            admittedManagedMcpTools.push(mcpTool);
        }
    }

    // 5. Compute excludedBuiltInTools: EVERY known, Worker-reported, or provider-offered
    //    native built-in NOT admitted to the sandbox (excluding `task`, gated separately,
    //    and excluding Copilot CLI alias partners of an admitted built-in such as `grep` <-> `rg`).
    const admittedBuiltInNameSet = new Set(admittedManagedBuiltIns.map((t) => t.name));
    const aliasBlockedFromExclude = new Set<string>();
    for (const pair of [["grep", "rg"]] as const) {
        if (pair.some((n) => admittedBuiltInNameSet.has(n))) {
            for (const n of pair) {
                if (!admittedBuiltInNameSet.has(n)) aliasBlockedFromExclude.add(n);
            }
        }
    }
    const allCandidateBuiltIns = new Set<string>(MANAGED_KNOWN_BUILT_IN_TOOL_NAMES);
    if (sandboxOs === "windows") {
        for (const extraName of WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES) {
            allCandidateBuiltIns.add(extraName);
        }
    }
    if (input.workerBuiltInNames) {
        for (const workerName of input.workerBuiltInNames) {
            if (typeof workerName === "string" && workerName.length > 0) {
                allCandidateBuiltIns.add(workerName);
            }
        }
    }
    for (const offeredName of offeredByName.keys()) {
        allCandidateBuiltIns.add(offeredName);
    }
    const excludedBuiltInTools: string[] = [];
    for (const name of allCandidateBuiltIns) {
        if (name === "task") continue;
        if (systemSet.has(name)) continue;
        if (admittedBuiltInNameSet.has(name)) continue;
        if (aliasBlockedFromExclude.has(name)) continue;
        excludedBuiltInTools.push(name);
    }
    excludedBuiltInTools.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // Compute catalog tools + digest over all admitted managed tool descriptors (built-in + approved remote + proxied MCP).
    // Normalize null/missing schemas to EMPTY_MANAGED_TOOL_SCHEMA so model schema and catalog schema always agree.
    const managedCatalogDescriptors: CatalogToolDescriptor[] = [
        ...admittedManagedBuiltIns,
        ...admittedManagedRegisteredTools.map((t) => ({
            name: t.name,
            inputSchema: t.inputSchema ?? t.parameters ?? EMPTY_MANAGED_TOOL_SCHEMA,
        })),
        ...admittedManagedMcpTools.map((t) => ({
            name: t.name,
            inputSchema: t.inputSchema ?? t.parameters ?? EMPTY_MANAGED_TOOL_SCHEMA,
        })),
    ];
    const managedCatalogTools: readonly ToolsSandboxCatalogTool[] = Object.freeze(
        managedCatalogDescriptors
            .filter((t) => typeof t?.name === "string" && t.name.length > 0)
            .map((t) => {
                const rawSchema = t.inputSchema !== undefined && t.inputSchema !== null
                    ? t.inputSchema
                    : (t.parameters !== undefined && t.parameters !== null ? t.parameters : EMPTY_MANAGED_TOOL_SCHEMA);
                return Object.freeze({
                    name: t.name,
                    inputSchema: stripUndefinedSchemaFields(rawSchema),
                });
            })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    );

    // Enforce provider-reported catalog byte budget (with safe pre-auth default) at routing time.
    const rawBudget = input.executorCapabilities?.maxCatalogBytes;
    const maxCatalogBytes = typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget > 0
        ? Math.floor(rawBudget)
        : DEFAULT_TOOLS_SANDBOX_MAX_CATALOG_BYTES;
    const catalogToolsBytes = Buffer.byteLength(canonicalizeJsonRfc8785(managedCatalogTools), "utf8");
    if (catalogToolsBytes > maxCatalogBytes) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: `Managed sandbox tool catalog (${catalogToolsBytes} bytes across ${managedCatalogTools.length} tools) exceeds executor maxCatalogBytes budget (${maxCatalogBytes} bytes). Narrow admitted tools or raise executorCapabilities.maxCatalogBytes.`,
            details: {
                catalogToolsBytes,
                maxCatalogBytes,
                toolCount: managedCatalogTools.length,
            },
        });
    }
    const catalogDigest = computeToolsSandboxCatalogDigest(managedCatalogTools);

    const admittedExecutionClasses = [...routes.entries()]
        .filter(([, r]) => r.route === "managed_read" || r.route === "managed_write")
        .map(([name, r]) => [name, r.route === "managed_read" ? "read" : "write"] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const fingerprintInput = canonicalizeJsonRfc8785({
        kind: input.binding.kind,
        sandboxId: input.binding.sandboxId ?? null,
        providerId: input.binding.providerId ?? null,
        profileId: input.binding.profileId ?? null,
        profileRevision: input.binding.profileRevision ?? null,
        workspaceRef: input.binding.workspaceRef ?? null,
        workspaceRevision: input.binding.workspaceRevision ?? null,
        catalogDigest,
        admittedExecutionClasses,
        admittedSystemTools: [...admittedSystemTools].sort(),
        admittedMcpServers: [...admittedMcpServers].sort(),
        excludedBuiltInTools,
        supportsScripts: input.executorCapabilities?.supportsScripts === true,
        ...(sandboxOs === "windows" ? { sandboxOs } : {}),
        ...(builtInToolsVersion !== null ? { builtInToolsVersion } : {}),
    });
    const fingerprint = crypto.createHash("sha256").update(fingerprintInput, "utf8").digest("hex");

    return {
        mode: "managed",
        sandboxOs,
        builtInToolsVersion,
        binding: input.binding,
        requiresSandboxAcquire: true,
        requiresCallJournal: true,
        supportsManagedScripts: input.executorCapabilities?.supportsScripts === true,
        admittedManagedBuiltIns,
        admittedManagedRegisteredTools,
        admittedManagedMcpTools,
        admittedSystemTools,
        admittedMcpServers,
        excludedBuiltInTools,
        refusedTools,
        refusedMcpServers,
        missingAgentTools,
        missingMcpServers,
        managedCatalogTools,
        catalogToolsBytes,
        maxCatalogBytes,
        catalogDigest,
        fingerprint,
        routeFor(toolName: string): ToolsSandboxToolRoute {
            const existing = routes.get(toolName);
            if (existing) return existing;
            if (POWERSHELL_BUILT_IN_TOOL_NAMES.has(toolName)) {
                return {
                    route: "refuse",
                    reason: sandboxOs !== "windows"
                        ? `PowerShell built-in tool "${toolName}" requires a Windows ToolsSandbox binding and cannot run on this sandbox or Worker.`
                        : `PowerShell built-in tool "${toolName}" is not admitted by the pinned Windows ToolsSandbox profile.`,
                };
            }
            return {
                route: "refuse",
                reason: `Tool "${toolName}" is not admitted by the session's ToolsSandbox routing table.`,
            };
        },
    };
}

/**
 * Prepare tool declarations for Copilot SDK v1 or v2 under a routing table.
 *
 * - For `mode: "direct"` (`null`), delegates directly to `prepareToolsForSdkVersion`
 *   with zero behavioral change.
 * - For `mode: "managed"`:
 *   - Built-ins admitted by `routingTable.admittedManagedBuiltIns` (already verified
 *     present in the real SDK `rpc.tools.list` catalog) are stamped with
 *     `overridesBuiltInTool: true` so the model always sees the exact admitted
 *     sandbox-proxied file-edit/shell tools, whatever family the CLI activates for
 *     the model, while never allowing any built-in to run on the worker.
 *   - Verified `"managed_read"` tools get `idempotent: true` on SDK v2;
 *     `"managed_write"` tools never get `idempotent: true`.
 *   - Refused tools are dropped before declarations reach the SDK.
 */
export function prepareManagedToolsForSdkVersion<T extends Record<string, any>>(
    tools: readonly T[],
    sdkVersion: CopilotSdkVersion,
    routingTable: ToolsSandboxRoutingTable,
    opts?: PrepareToolsForSdkVersionOptions,
): T[] {
    if (routingTable.mode === "direct") {
        return prepareToolsForSdkVersion(tools, sdkVersion, opts);
    }

    const admittedBuiltInNames = new Set(routingTable.admittedManagedBuiltIns.map((t) => t.name));
    const filtered: T[] = [];

    for (const tool of tools) {
        if (!tool || typeof tool !== "object" || typeof tool.name !== "string") continue;
        const route = routingTable.routeFor(tool.name);
        if (route.route === "refuse") continue;

        const isBuiltIn = MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(tool.name) || admittedBuiltInNames.has(tool.name);
        if (isBuiltIn && route.route !== "system_worker") {
            if (!admittedBuiltInNames.has(tool.name)) continue;
            const shaped: Record<string, any> = { ...tool };
            delete shaped.onlyOverridesBuiltInTool;
            shaped.overridesBuiltInTool = true;
            if (sdkVersion === "v2" && route.route === "managed_read" && shaped.idempotent === undefined) {
                shaped.idempotent = true;
            }
            filtered.push(shaped as T);
            continue;
        }

        if (sdkVersion === "v2" && route.route === "managed_read" && tool.idempotent === undefined) {
            filtered.push({ ...tool, idempotent: true });
        } else {
            filtered.push(tool);
        }
    }

    return prepareToolsForSdkVersion(filtered, sdkVersion, opts);
}

export interface NegotiateToolsSandboxCatalogInput {
    readonly requestedCatalog: ToolsSandboxCatalog;
    readonly requestedWorkspaceRevision: string | null;
    readonly handle: ToolsSandboxManagedHandle;
}

/**
 * Verify the acquired managed handle against the requested catalog digest and
 * workspace revision BEFORE invoking any tool. Throws typed provider errors on
 * mismatch (never falls back or switches profiles).
 */
export function negotiateToolsSandboxCatalog(
    input: NegotiateToolsSandboxCatalogInput,
): { readonly startId: string; readonly catalogDigest: string; readonly workspaceRevision: string | null } {
    const { requestedCatalog, requestedWorkspaceRevision, handle } = input;
    if (!handle || handle.kind !== "managed") {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed catalog negotiation requires a managed sandbox handle.",
        });
    }
    if (handle.catalogDigest !== requestedCatalog.digest) {
        throw new ToolsSandboxProviderError({
            code: "CATALOG_MISMATCH",
            retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.CATALOG_MISMATCH,
            message: `Pinned profile executor catalog digest (${handle.catalogDigest}) does not match requested catalog (${requestedCatalog.ref}:${requestedCatalog.digest}).`,
        });
    }
    if (requestedWorkspaceRevision !== handle.workspaceRevision) {
        throw new ToolsSandboxProviderError({
            code: "WORKSPACE_UNAVAILABLE",
            retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.WORKSPACE_UNAVAILABLE,
            message: `Sandbox workspace revision (${String(handle.workspaceRevision)}) does not match requested revision (${String(requestedWorkspaceRevision)}).`,
        });
    }
    return {
        startId: handle.startId,
        catalogDigest: handle.catalogDigest,
        workspaceRevision: handle.workspaceRevision,
    };
}

export interface ResolveNativeTaskSandboxAccessInput {
    readonly parentBinding: ToolsSandboxSessionBindingView;
    readonly parentRoutingTable: ToolsSandboxRoutingTable;
    readonly taskName: string;
    readonly requestedTools: readonly string[];
    readonly readOnlyTask?: boolean;
}

export type ResolveNativeTaskSandboxAccessResult =
    | {
        readonly ok: true;
        readonly binding: ToolsSandboxSessionBindingView;
        readonly admittedTools: readonly string[];
    }
    | {
        readonly ok: false;
        readonly code: "FORBIDDEN" | "SANDBOX_DETACHED";
        readonly message: string;
    };

/**
 * Enforce native task inheritance:
 * - Inherits parent's exact `ToolsSandboxBinding` and `agent` channel.
 * - Intersects `childGrants ∩ parentGrants`.
 * - Refuses before start if reduced grants cannot be enforced on shared tools
 *   (e.g., a read-only native task requesting an unrestricted shell / write tool).
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla FilterManagedNativeSubagents, FilterWindowsChildShell
export function resolveNativeTaskSandboxAccess(
    input: ResolveNativeTaskSandboxAccessInput,
): ResolveNativeTaskSandboxAccessResult {
    if (input.parentBinding.kind === "null") {
        return {
            ok: true,
            binding: input.parentBinding,
            admittedTools: [...input.requestedTools],
        };
    }
    if (input.parentBinding.membershipState && input.parentBinding.membershipState !== "active") {
        return {
            ok: false,
            code: "SANDBOX_DETACHED",
            message: `Parent session sandbox membership is ${input.parentBinding.membershipState}; native task "${input.taskName}" cannot start.`,
        };
    }

    const admitted: string[] = [];
    for (const toolName of input.requestedTools) {
        // Native sub-agents receive NO PowerShell tools (default off), and on
        // Windows managed sandboxes receive NO shell tools (PowerShell or Bash) even if a
        // generic Windows provider offers Bash to the parent.
        if (POWERSHELL_BUILT_IN_TOOL_NAMES.has(toolName)) {
            continue;
        }
        if (input.parentRoutingTable.sandboxOs === "windows" && BASH_BUILT_IN_TOOL_NAMES.has(toolName)) {
            continue;
        }
        const route = input.parentRoutingTable.routeFor(toolName);
        if (route.route === "refuse") {
            // Intersected out because parent does not hold it.
            continue;
        }
        if (input.readOnlyTask && route.route === "managed_write") {
            return {
                ok: false,
                code: "FORBIDDEN",
                message: `Native task "${input.taskName}" requests write/unrestricted tool "${toolName}", which cannot enforce reduced read-only grants on the shared sandbox channel.`,
            };
        }
        admitted.push(toolName);
    }

    return {
        ok: true,
        binding: input.parentBinding,
        admittedTools: admitted,
    };
}

export interface ResolveChildToolsSandboxInheritanceInput {
    readonly parentBinding: ToolsSandboxSessionBindingView;
    /** Any explicit toolsSandbox override supplied by caller — always rejected with INVALID_INPUT. */
    readonly explicitOverride?: unknown;
    readonly childOwnerId: string | null;
    readonly childTrustPolicy?: string | null;
    readonly childWorkspaceRef?: string | null;
}

export type ChildToolsSandboxInheritance =
    | { readonly kind: "null" }
    | {
        readonly kind: "dedicated";
        readonly mintNewSandbox: true;
        readonly providerId: string;
        readonly profileId: string;
        readonly profileRevision: string;
    }
    | {
        readonly kind: "shared";
        readonly sandboxId: string;
    };

/**
 * Unoverridable child placement inheritance for durable children (`spawn_agent`,
 * child Workflows, Workflow agent steps). Never falls back to `dedicated` or `null`.
 */
export function resolveChildToolsSandboxInheritance(
    input: ResolveChildToolsSandboxInheritanceInput,
): ChildToolsSandboxInheritance {
    if (input.explicitOverride !== undefined) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Child sessions inherit ToolsSandbox placement from their parent and cannot override toolsSandbox.",
        });
    }

    const parent = input.parentBinding;
    if (!parent || typeof parent.kind !== "string") {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: "Parent session sandbox binding is missing or unreadable.",
        });
    }

    if (parent.kind === "null") {
        return { kind: "null" };
    }

    if (parent.membershipState && parent.membershipState !== "active") {
        throw new ToolsSandboxError({
            code: "SANDBOX_DETACHED",
            retryable: false,
            message: `Parent session sandbox membership is ${parent.membershipState}; cannot spawn managed child.`,
        });
    }

    if (parent.kind === "dedicated") {
        if (!parent.providerId || !parent.profileId || !parent.profileRevision) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: "Parent dedicated sandbox binding is missing pinned provider/profile metadata.",
            });
        }
        return {
            kind: "dedicated",
            mintNewSandbox: true,
            providerId: parent.providerId,
            profileId: parent.profileId,
            profileRevision: parent.profileRevision,
        };
    }

    // Shared parent: child joins the EXACT same sandboxId only when owner, trust policy, and folders match.
    if (!parent.sandboxId) {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: "Parent shared sandbox binding is missing sandboxId.",
        });
    }
    if (!input.childOwnerId || (parent.ownerId && input.childOwnerId !== parent.ownerId)) {
        throw new ToolsSandboxError({
            code: "FORBIDDEN",
            retryable: false,
            message: `Child owner "${String(input.childOwnerId)}" does not match shared sandbox "${parent.sandboxId}" owner.`,
        });
    }
    if (parent.trustPolicy && input.childTrustPolicy && parent.trustPolicy !== input.childTrustPolicy) {
        throw new ToolsSandboxError({
            code: "FORBIDDEN",
            retryable: false,
            message: `Child trust policy "${input.childTrustPolicy}" does not match shared sandbox "${parent.sandboxId}".`,
        });
    }
    if (parent.workspaceRef && input.childWorkspaceRef && parent.workspaceRef !== input.childWorkspaceRef) {
        throw new ToolsSandboxError({
            code: "WORKSPACE_MISMATCH",
            retryable: false,
            message: `Child workspace "${input.childWorkspaceRef}" does not match shared sandbox "${parent.sandboxId}" retained workspace "${parent.workspaceRef}".`,
        });
    }
    return {
        kind: "shared",
        sandboxId: parent.sandboxId,
    };
}

/**
 * Convenience helper to validate an explicit selection passed to child creation
 * (which is always disallowed).
 */
export function rejectChildToolsSandboxOverride(explicitSelection: ToolsSandboxSelection | unknown): void {
    if (explicitSelection !== undefined) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Child sessions cannot override toolsSandbox; placement is strictly inherited from the parent session.",
        });
    }
}

export interface ManagedCustomAgentLike {
    readonly name: string;
    readonly tools?: readonly string[] | null;
    readonly mcpServers?: Record<string, unknown>;
}

export interface FilteredManagedCustomAgents<T extends ManagedCustomAgentLike> {
    readonly admitted: readonly T[];
    readonly refused: readonly { readonly name: string; readonly code: "FORBIDDEN" | "SANDBOX_DETACHED"; readonly message: string }[];
    readonly admittedToolsByAgent: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Filter native-task customAgent definitions for a managed sandbox session:
 *  - Always strips worker `mcpServers`.
 *  - Intersects requested tools against `parentRoutingTable` via `resolveNativeTaskSandboxAccess`.
 *  - Treats `swarm-explore` as a read-only native task so unenforceable write/shell grants are refused.
 *  - Drops tasks that are refused or end up with zero admitted tools.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla FilterManagedNativeSubagents
export function filterManagedCustomAgents<T extends ManagedCustomAgentLike>(
    agents: readonly T[],
    parentBinding: ToolsSandboxSessionBindingView,
    parentRoutingTable: ToolsSandboxRoutingTable,
): FilteredManagedCustomAgents<T> {
    const admitted: T[] = [];
    const refused: { readonly name: string; readonly code: "FORBIDDEN" | "SANDBOX_DETACHED"; readonly message: string }[] = [];
    const admittedToolsByAgent = new Map<string, ReadonlySet<string>>();

    for (const agent of agents) {
        const readOnlyTask = agent.name === READ_ONLY_NATIVE_TASK;
        const requested = Array.isArray(agent.tools) ? agent.tools : NATIVE_SUBAGENT_TOOLS;
        const access = resolveNativeTaskSandboxAccess({
            parentBinding,
            parentRoutingTable,
            taskName: agent.name,
            requestedTools: requested,
            readOnlyTask,
        });
        if (!access.ok) {
            refused.push({ name: agent.name, code: access.code, message: access.message });
            continue;
        }
        if (access.admittedTools.length === 0) {
            refused.push({
                name: agent.name,
                code: "FORBIDDEN",
                message: `Native task "${agent.name}" has no admitted managed sandbox tools.`,
            });
            continue;
        }
        const { mcpServers: _droppedMcp, ...rest } = agent;
        admitted.push({ ...rest, tools: [...access.admittedTools] } as unknown as T);
        admittedToolsByAgent.set(agent.name, new Set(access.admittedTools));
    }

    return { admitted, refused, admittedToolsByAgent };
}

// ─── Tool Results for the Model ───────────────────────────────────────────────


export { formatManagedToolResultForModel, isCliToolResult } from "./tools-sandbox-call-end.js";

/**
 * One page of a stored output for the model: the plain text, a line break, then the `[sandbox]` line with the offsets.
 * For UTF-8 text, it is exactly the bytes from `offset` to `nextOffset`; a character that does not fit starts the next
 * page. Other bytes show as replacement characters.
 */
export async function readManagedOutputPage(
    read: (offset: number, limit: number) => Promise<Uint8Array>,
    offset: number,
    limit: number,
): Promise<string> {
    const bytes = await read(offset, limit + 1);
    const endReached = bytes.byteLength <= limit;
    const page = bytes.subarray(0, endReached ? bytes.byteLength : utf8Boundary(bytes, limit));
    return `${Buffer.from(page).toString("utf8")}\n`
        + `[sandbox] offset: ${offset}; nextOffset: ${offset + page.byteLength}; endReached: ${endReached}`;
}

/** The default limit of the Copilot CLI: it saves a longer tool result to a file and gives the model the path. */
const WORKER_TOOL_TEXT_MAX_BYTES = 20_480;
/** Tools with a higher limit: the agent could not ask for the rest of its instructions, and a page is bounded already. */
const WORKER_TOOL_TEXT_LIMITS: ReadonlyMap<string, number> = new Map([
    ["load_skill", 102_400],
    ["load_agent_guidelines", 102_400],
    [MANAGED_SANDBOX_READ_OUTPUT_TOOL, 65_536],
]);

/**
 * Cut a long result of a tool that runs on the Worker in a sandbox session. The agent's file tools run in the sandbox,
 * so a file on the Worker is out of their reach: the text says what is missing and how to ask for less.
 */
export function boundWorkerToolResult(toolName: string, result: unknown): unknown {
    if (result === null || result === undefined) return result;
    const limit = WORKER_TOOL_TEXT_LIMITS.get(toolName) ?? WORKER_TOOL_TEXT_MAX_BYTES;
    const text = typeof result === "string" ? result : isCliToolResult(result) ? result.textResultForLlm : JSON.stringify(result) ?? "";
    const size = Buffer.byteLength(text, "utf8");
    if (size <= limit) return result;
    const head = truncateUtf8(text, limit - 300);
    const kb = (count: number) => `${(count / 1024).toFixed(1)} KB`;
    const shown = Buffer.byteLength(head, "utf8");
    const cut = `${head}\n[Cut: this is the first ${kb(shown)} of ${kb(size)}; ${kb(size - shown)} is missing. `
        + "To read more, call the tool again and ask for less, if it allows that: a narrower filter, a smaller limit, a later offset or a shorter answer.]";
    if (!isCliToolResult(result)) return cut;
    const { sessionLog: _uncut, ...rest } = result;
    return { ...rest, textResultForLlm: cut };
}

/** Apply {@link boundWorkerToolResult} to every tool that the sandbox catalog does not run. */
export function boundWorkerTools<T extends Pick<Tool<any>, "name" | "handler">>(tools: T[], catalog: ToolsSandboxCatalog): T[] {
    const inSandbox = new Set(catalog.tools?.map((tool) => tool.name));
    return tools.map((tool) => {
        const { handler } = tool;
        if (!handler || inSandbox.has(tool.name)) return tool;
        return { ...tool, handler: async (args: any, invocation: any) => boundWorkerToolResult(tool.name, await handler(args, invocation)) };
    });
}

// ─── Call Identity Helpers (deterministic, from canonical input tuples) ───

/**
 * Return raw sourceCallId verbatim when it matches the ToolsSandbox identifier grammar; otherwise
 * return `'h:' + sha256(raw).slice(0, 40)`, a 160-bit hash prefix. Both forms share one namespace.
 */
export function encodeInjectiveSourceCallId(raw: string): string {
    if (typeof raw !== "string" || raw.length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "ToolsSandbox sourceCallId must be a non-empty string.",
        });
    }
    if (isValidToolsSandboxIdentifier(raw)) return raw;
    const digest = crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 40);
    return `h:${digest}`;
}

/**
 * Deterministic callId for managed agent turns, from the canonical input tuple (160-bit hash prefix):
 *   callId: `t:<transcriptEpoch>.<turnIndex>:<sha256(JCS(["agent", epoch, turnIndex, taskKey ?? null, sourceCallId, modelRun])).slice(0, 40)>`
 *   turnId: `<transcriptEpoch>.<turnIndex>`
 * A model service can count its call ids, so each run of the model has a name of its own (`modelRun`). The next attempt of a turn, or a
 * later turn with the same index, then never gets the id of an old call. Calls are found by the id in their row, not by this formula.
 */
export function deriveInjectiveAgentCallId(input: {
    readonly transcriptEpoch: number;
    readonly turnIndex: number;
    readonly sourceCallId: string;
    readonly taskKey?: string | null;
    readonly modelRun?: string;
}): { readonly callId: string; readonly turnId: string; readonly sourceCallId: string } {
    if (!Number.isInteger(input.transcriptEpoch) || input.transcriptEpoch < 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed agent call identity requires integer transcriptEpoch >= 0.",
        });
    }
    if (!Number.isInteger(input.turnIndex) || input.turnIndex < 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed agent call identity requires integer turnIndex >= 0.",
        });
    }
    if (typeof input.sourceCallId !== "string" || input.sourceCallId.length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed agent call identity requires non-empty sourceCallId.",
        });
    }
    const taskKey = typeof input.taskKey === "string" && input.taskKey.length > 0 ? input.taskKey : null;
    const canonical = canonicalizeJsonRfc8785([
        "agent",
        input.transcriptEpoch,
        input.turnIndex,
        taskKey,
        input.sourceCallId,
        ...(input.modelRun ? [input.modelRun] : []),
    ]);
    const digest = crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 40);
    const turnId = `${input.transcriptEpoch}.${input.turnIndex}`;
    return {
        callId: `t:${turnId}:${digest}`,
        turnId,
        sourceCallId: encodeInjectiveSourceCallId(input.sourceCallId),
    };
}

/** The call that runs attempt `attempt` of a script. Each try for a place in the sandbox has a name of its own. */
export function workflowScriptCallId(step: { readonly workflowRunId: string; readonly nodeExecutionId: string }, attempt: number, tryNumber: number): string {
    const canonical = canonicalizeJsonRfc8785(["workflow-script", step.workflowRunId, step.nodeExecutionId, attempt, tryNumber]);
    return `wfs:${attempt}.${tryNumber}:${crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 40)}`;
}

/** Whether a call belongs to this script step: the call of the script itself, or a tool call of it, in any attempt. */
export function isCallOfWorkflowScript(callId: string, step: { readonly workflowRunId: string; readonly nodeExecutionId: string }): boolean {
    const [, kind, attempt, ordinal] = /^(wfs?):(\d+)\.(\d+):/.exec(callId) ?? [];
    if (kind === undefined) return false;
    return callId === (kind === "wfs" ? workflowScriptCallId(step, Number(attempt), Number(ordinal))
        : deriveInjectiveWorkflowCallId({ ...step, attempt: Number(attempt), callOrdinal: Number(ordinal) }).callId);
}

/** The attempt of a script step that this call belongs to. Null: it is no call of a script. */
export function attemptOfWorkflowCall(callId: string): number | null {
    const attempt = /^wfs?:(\d+)\./.exec(callId)?.[1];
    return attempt === undefined ? null : Number(attempt);
}

/**
 * Deterministic callId for managed Workflow tool calls, from the canonical input tuple (160-bit hash prefix):
 *   callId: `wf:<attempt>.<callOrdinal>:<sha256(JCS(["workflow", workflowRunId, nodeExecutionId, attempt, callOrdinal])).slice(0, 40)>`
 *   turnId: null
 */
export function deriveInjectiveWorkflowCallId(input: {
    readonly workflowRunId: string;
    readonly nodeExecutionId: string;
    readonly attempt: number;
    readonly callOrdinal: number;
}): { readonly callId: string; readonly turnId: null; readonly sourceCallId: string } {
    if (typeof input.workflowRunId !== "string" || input.workflowRunId.trim().length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed workflow call identity requires non-empty workflowRunId.",
        });
    }
    if (typeof input.nodeExecutionId !== "string" || input.nodeExecutionId.trim().length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed workflow call identity requires non-empty nodeExecutionId.",
        });
    }
    if (!Number.isInteger(input.attempt) || input.attempt < 1) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed workflow call identity requires integer attempt >= 1.",
        });
    }
    if (!Number.isInteger(input.callOrdinal) || input.callOrdinal < 1) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed workflow call identity requires integer callOrdinal >= 1.",
        });
    }
    const canonical = canonicalizeJsonRfc8785([
        "workflow",
        input.workflowRunId,
        input.nodeExecutionId,
        input.attempt,
        input.callOrdinal,
    ]);
    const digest = crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 40);
    const callId = `wf:${input.attempt}.${input.callOrdinal}:${digest}`;
    return {
        callId,
        turnId: null,
        sourceCallId: callId,
    };
}

export function toToolsSandboxBinding(
    binding: ToolsSandboxSessionBindingView,
    allocationId: string,
): ToolsSandboxBinding {
    if (binding.kind === "null"
        || !binding.sandboxId
        || !binding.providerId
        || !binding.profileId
        || !binding.profileRevision
        || !binding.ownerId) {
        throw new ToolsSandboxError({
            code: "SANDBOX_BINDING_MISSING",
            retryable: false,
            message: "Incomplete managed ToolsSandboxBinding record.",
        });
    }
    return {
        sandboxId: binding.sandboxId,
        allocationId,
        providerId: binding.providerId,
        profileId: binding.profileId,
        profileRevision: binding.profileRevision,
        ownerId: binding.ownerId,
        lifetime: binding.kind,
    };
}
