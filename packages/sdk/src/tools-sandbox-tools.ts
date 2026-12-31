/**
 * Single shared ToolsSandbox operation descriptor and agent-tool factory.
 *
 * Every client surface (SDK, Web API, MCP, Agent Tools, CLI) derives its
 * operation list, parameter names, and schemas directly from `OPERATIONS` in
 * `packages/sdk/api/src/protocol.js` via `TOOLS_SANDBOX_OPERATION_SPECS`.
 * Any unmapped protocol operation or parameter throws at module load so
 * surfaces can never silently drift.
 *
 * PilotSwarm stays provider-neutral: no host infrastructure terms appear here.
 * Host-specific administrative tools are generated strictly from trusted
 * startup-registered `AdminContribution` manifests.
 */
import { defineTool } from "@github/copilot-sdk";
import type { Tool } from "@github/copilot-sdk";
import { OPERATIONS, type Operation } from "../api/index.js";
import {
    TOOLS_SANDBOX_PROVIDER_ERROR_CODES,
    TOOLS_SANDBOX_SERVICE_ERROR_CODES,
    ToolsSandboxError,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    toPublicToolsSandboxProfile,
} from "./tools-sandbox.js";
import {
    normalizeAdminOperationKey,
    type SerializableAdminContribution,
    type SerializableAdminContributionOperation,
} from "./tools-sandbox-admin.js";
import type {
    ToolsSandboxManagementService,
    ToolsSandboxCallerPrincipal,
} from "./tools-sandbox-management.js";

const TOOLS_SANDBOX_MANAGEMENT_SERVICE_BRAND = Symbol.for("pilotswarm.toolsSandbox.managementService");

// ─── Shared Selection Schema (Strict Discriminated Union) ────────────────────

export const TOOLS_SANDBOX_SELECTION_VARIANTS = Object.freeze([
    Object.freeze({
        type: "object",
        description: "Worker placement.",
        properties: {
            kind: { type: "string", enum: ["null"] },
        },
        required: ["kind"],
        additionalProperties: false,
    }),
    Object.freeze({
        type: "object",
        description: "Dedicated per-session sandbox.",
        properties: {
            kind: { type: "string", enum: ["dedicated"] },
            profileId: { type: "string", minLength: 1 },
        },
        required: ["kind", "profileId"],
        additionalProperties: false,
    }),
    Object.freeze({
        type: "object",
        description: "Shared named sandbox.",
        properties: {
            kind: { type: "string", enum: ["shared"] },
            sandboxId: { type: "string", minLength: 1 },
        },
        required: ["kind", "sandboxId"],
        additionalProperties: false,
    }),
] as const);

export const TOOLS_SANDBOX_SELECTION_SCHEMA = Object.freeze({
    description: "Worker ({ kind: 'null' }), Dedicated ({ kind: 'dedicated', profileId }), or Shared ({ kind: 'shared', sandboxId }).",
    anyOf: TOOLS_SANDBOX_SELECTION_VARIANTS,
});

const WORKSPACE_REF_SCHEMA = Object.freeze({
    type: "object",
    description: "Workspace folder { root, folder? }.",
    properties: {
        schema: { type: "integer", enum: [1] },
        root: { type: "string", minLength: 1 },
        folder: { type: "string" },
        extra: { type: "object" },
    },
    required: ["root"],
    additionalProperties: false,
});

// ─── Admin Agent Identity Precedent (mirrors featureTools in session-manager) ─

/**
 * The management agents. Only they get the tools that manage sandboxes: the 8 owner
 * tools, and the administrator tools (retire, deployment default, host
 * AdminContributions) when their session owner also holds the deployment admin role.
 * Ordinary sessions, sub-agents, and Workflow agent steps get none of them, even when
 * owned by an administrator.
 */
export const TOOLS_SANDBOX_ADMIN_AGENT_IDS: ReadonlySet<string> = new Set([
    "resourcemgr",
    "pilotswarm",
    "agent-manager",
    "generic-superagent",
]);

export function holdsToolsSandboxAdminTools(agentIdentity?: string | null): boolean {
    return TOOLS_SANDBOX_ADMIN_AGENT_IDS.has(String(agentIdentity ?? ""));
}

// ─── Shared Operation Table (Derived Directly from protocol.js OPERATIONS) ───

export interface ToolsSandboxJsonSchemaProperty {
    type?: string | readonly string[];
    description?: string;
    enum?: readonly (string | number | boolean)[];
    minimum?: number;
    maximum?: number;
    minLength?: number;
    maxLength?: number;
    properties?: Readonly<Record<string, ToolsSandboxJsonSchemaProperty>>;
    required?: readonly string[];
    items?: ToolsSandboxJsonSchemaProperty;
    minItems?: number;
    additionalProperties?: boolean;
    nullable?: boolean;
    anyOf?: readonly ToolsSandboxJsonSchemaProperty[];
}

export interface ToolsSandboxToolParametersSchema {
    readonly type: "object";
    readonly properties: Readonly<Record<string, ToolsSandboxJsonSchemaProperty>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
}

export interface ToolsSandboxOperationSpec {
    readonly operation: string;
    readonly toolName: string;
    readonly cliPath: readonly string[];
    readonly method: Operation["method"];
    readonly path: string;
    readonly admin: boolean;
    readonly agentExposed: boolean;
    readonly mcpExposed: boolean;
    readonly agentExclusionReason?: string;
    readonly paramNames: readonly string[];
    readonly description: string;
    readonly parameters: ToolsSandboxToolParametersSchema;
}

interface OperationBindingMeta {
    readonly cliPath: readonly string[];
    readonly description: string;
    readonly requiredParams: readonly string[];
    readonly agentExposed?: boolean;
    readonly mcpExposed?: boolean;
    readonly agentExclusionReason?: string;
    readonly bodyParamSchemas: Readonly<Record<string, ToolsSandboxJsonSchemaProperty>>;
}

const OPERATION_BINDINGS: Record<string, OperationBindingMeta> = {
    listToolsSandboxProfiles: {
        cliPath: ["sandboxes", "profiles"],
        description: "List permitted sandbox profiles and effective defaults.",
        requiredParams: [],
        bodyParamSchemas: {
            agentId: { type: "string", minLength: 1, description: "Filter by agent ID." },
        },
    },
    getToolsSandboxDefaults: {
        cliPath: ["sandboxes", "defaults", "get"],
        description: "Read deployment, user, and effective sandbox defaults.",
        requiredParams: [],
        bodyParamSchemas: {},
    },
    setToolsSandboxDefault: {
        cliPath: ["sandboxes", "defaults", "set"],
        description: "Set a user or deployment sandbox default (null clears user default).",
        requiredParams: ["scope", "selection"],
        bodyParamSchemas: {
            scope: { type: "string", enum: ["user", "deployment"] },
            selection: {
                anyOf: [
                    ...TOOLS_SANDBOX_SELECTION_VARIANTS,
                    { type: "null" },
                ],
            },
        },
    },
    createToolsSandbox: {
        cliPath: ["sandboxes", "create"],
        description: "Create a named shared sandbox and retain its workspace.",
        requiredParams: ["name", "profileId", "idempotencyKey"],
        bodyParamSchemas: {
            name: { type: "string", minLength: 1, maxLength: 200 },
            profileId: { type: "string", minLength: 1 },
            workspace: {
                anyOf: [
                    WORKSPACE_REF_SCHEMA,
                    { type: "null" },
                ],
            },
            idempotencyKey: { type: "string", minLength: 1, maxLength: 200 },
        },
    },
    listToolsSandboxes: {
        cliPath: ["sandboxes", "list"],
        description: "List your own named sandboxes.",
        requiredParams: [],
        bodyParamSchemas: {
            includeDeleted: { type: "boolean" },
        },
    },
    getToolsSandbox: {
        cliPath: ["sandboxes", "get"],
        description: "Inspect one owned sandbox (profile, workspace, members, state, version).",
        requiredParams: ["sandboxId"],
        bodyParamSchemas: {
            sandboxId: { type: "string", minLength: 1 },
        },
    },
    detachToolsSandboxSession: {
        cliPath: ["sandboxes", "detach"],
        description: "Permanently detach one session from an owned named sandbox.",
        requiredParams: ["sandboxId", "sessionId", "version"],
        bodyParamSchemas: {
            sandboxId: { type: "string", minLength: 1 },
            sessionId: { type: "string", minLength: 1 },
            version: { type: "integer", minimum: 1 },
        },
    },
    deleteToolsSandbox: {
        cliPath: ["sandboxes", "delete"],
        description: "Delete an owned named sandbox with zero active members.",
        requiredParams: ["sandboxId", "version"],
        bodyParamSchemas: {
            sandboxId: { type: "string", minLength: 1 },
            version: { type: "integer", minimum: 1 },
        },
    },
    stopToolsSandboxCompute: {
        cliPath: ["sandboxes", "stop"],
        description: "Stop compute for an owned Dedicated or Shared sandbox (or any sandbox as admin) while keeping the sandbox, session bindings, and workspace intact.",
        requiredParams: ["sandboxId", "version"],
        agentExposed: false,
        mcpExposed: true,
        agentExclusionReason: "Stopping sandbox compute is a human action (SDK management, Web API, CLI, MCP as a person) and is not offered to the agent of the sandbox itself; calls carrying originatingSessionId are refused with 403 FORBIDDEN.",
        bodyParamSchemas: {
            sandboxId: { type: "string", minLength: 1 },
            version: { type: "integer", minimum: 1 },
            originatingSessionId: { type: "string" },
        },
    },
    restartToolsSandbox: {
        cliPath: ["sandboxes", "restart"],
        description: "Restart the sandbox of a session: all that runs in it ends. Files in its folders stay; other files can be lost. onlyIfStopped: only wake a stopped sandbox, and end nothing. Returns when it runs.",
        requiredParams: ["sessionId"],
        agentExposed: false,
        mcpExposed: true,
        agentExclusionReason: "Restarting a sandbox is a human action (portal, SDK management, Web API, CLI, MCP as a person) and is not offered to the agent of the sandbox itself; calls carrying originatingSessionId are refused with 403 FORBIDDEN.",
        bodyParamSchemas: {
            sessionId: { type: "string", minLength: 1 },
            originatingSessionId: { type: "string" },
            onlyIfStopped: { type: "boolean" },
        },
    },
    retireToolsSandbox: {
        cliPath: ["sandboxes", "retire"],
        description: "Admin: retire a named sandbox, or only preview it (dryRun). Retiring keeps the files in its folders and deletes files that are only in the sandbox.",
        requiredParams: ["sandboxId", "version"],
        bodyParamSchemas: {
            sandboxId: { type: "string", minLength: 1 },
            version: { type: "integer", minimum: 1 },
            dryRun: { type: "boolean" },
            reason: { type: "string" },
        },
    },
    listAdminContributions: {
        cliPath: ["admin", "list"],
        description: "Admin: list startup-registered host administrative extensions.",
        requiredParams: [],
        bodyParamSchemas: {},
    },
    invokeAdminOperation: {
        cliPath: ["admin", "invoke"],
        description: "Admin: invoke a startup-registered host administrative operation.",
        requiredParams: ["operation"],
        bodyParamSchemas: {
            operation: { type: "string", minLength: 1 },
            input: { type: "object" },
        },
    },
};

function deriveParamSchema(opName: string, paramKey: string, paramSpec: any, binding: OperationBindingMeta): ToolsSandboxJsonSchemaProperty {
    const declared = binding.bodyParamSchemas[paramKey];
    if (!declared) {
        throw new Error(`ToolsSandbox parameter "${opName}.${paramKey}" has no schema binding in tools-sandbox-tools.ts.`);
    }
    if (paramSpec?.in === "query" && paramSpec.type) {
        const expectedType = paramSpec.type === "number" ? "integer" : paramSpec.type;
        const actualType = Array.isArray(declared.type) ? declared.type[0] : declared.type;
        if (actualType !== expectedType && !(expectedType === "integer" && actualType === "number")) {
            throw new Error(`ToolsSandbox parameter "${opName}.${paramKey}" type "${String(actualType)}" conflicts with protocol.js query type "${String(paramSpec.type)}".`);
        }
    }
    if (paramSpec?.in === "path" && declared.type !== "string") {
        throw new Error(`ToolsSandbox path parameter "${opName}.${paramKey}" must have type "string".`);
    }
    return declared;
}

const PROTOCOL_SANDBOX_OPS = OPERATIONS.filter(
    (op) =>
        op.path.startsWith("/tools-sandboxes")
        || op.path.startsWith("/admin/extensions")
        || op.path.includes("/tools-sandbox/"),
);

export const TOOLS_SANDBOX_OPERATION_NAMES: readonly string[] = Object.freeze(
    PROTOCOL_SANDBOX_OPS.map((op) => op.name),
);

export type ToolsSandboxOperationName = (typeof TOOLS_SANDBOX_OPERATION_NAMES)[number];

function buildSpecFromProtocolOp(op: Operation): ToolsSandboxOperationSpec {
    const binding = OPERATION_BINDINGS[op.name];
    if (!binding) {
        throw new Error(`ToolsSandbox protocol operation "${op.name}" is missing from OPERATION_BINDINGS.`);
    }
    const rawParams = (op.params ?? {}) as Record<string, any>;
    const paramNames = Object.freeze(Object.keys(rawParams));
    for (const extraKey of Object.keys(binding.bodyParamSchemas)) {
        if (!Object.prototype.hasOwnProperty.call(rawParams, extraKey)) {
            throw new Error(`ToolsSandbox binding "${op.name}" lists parameter "${extraKey}" not present in protocol.js.`);
        }
    }
    const properties: Record<string, ToolsSandboxJsonSchemaProperty> = {};
    for (const key of paramNames) {
        properties[key] = deriveParamSchema(op.name, key, rawParams[key], binding);
    }
    for (const reqKey of binding.requiredParams) {
        if (!paramNames.includes(reqKey)) {
            throw new Error(`ToolsSandbox binding "${op.name}" marks unknown parameter "${reqKey}" required.`);
        }
    }
    const opMeta = op as Operation & { admin?: boolean; access?: string };
    const agentExposed = binding.agentExposed !== false;
    const mcpExposed = binding.mcpExposed ?? agentExposed;
    return Object.freeze({
        operation: op.name,
        toolName: normalizeAdminOperationKey(op.name),
        cliPath: Object.freeze([...binding.cliPath]),
        method: op.method,
        path: op.path,
        admin: Boolean(opMeta.admin || opMeta.access === "fleet:admin"),
        agentExposed,
        mcpExposed,
        ...(binding.agentExclusionReason ? { agentExclusionReason: binding.agentExclusionReason } : {}),
        paramNames,
        description: binding.description,
        parameters: Object.freeze({
            type: "object" as const,
            properties: Object.freeze(properties),
            required: Object.freeze([...binding.requiredParams]),
            additionalProperties: false as const,
        }),
    });
}

export const TOOLS_SANDBOX_OPERATION_SPECS: readonly ToolsSandboxOperationSpec[] = Object.freeze(
    PROTOCOL_SANDBOX_OPS.map(buildSpecFromProtocolOp),
);

export const TOOLS_SANDBOX_TOOL_NAMES: readonly string[] = Object.freeze(
    TOOLS_SANDBOX_OPERATION_SPECS.map((spec) => spec.toolName),
);

export function getToolsSandboxOperationSpec(operationOrToolName: string): ToolsSandboxOperationSpec | undefined {
    return TOOLS_SANDBOX_OPERATION_SPECS.find(
        (s) => s.operation === operationOrToolName || s.toolName === operationOrToolName,
    );
}

// ─── Canonical Error Normalization & Sanitization ───────────────────

export const TOOLS_SANDBOX_SPECIFIC_ERROR_CODES: ReadonlySet<string> = new Set([
    ...TOOLS_SANDBOX_SERVICE_ERROR_CODES.filter((c) => c !== "INVALID_INPUT" && c !== "FORBIDDEN"),
    ...TOOLS_SANDBOX_PROVIDER_ERROR_CODES,
]);

export const TOOLS_SANDBOX_ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set([
    ...TOOLS_SANDBOX_SERVICE_ERROR_CODES,
    ...TOOLS_SANDBOX_PROVIDER_ERROR_CODES,
    "NOT_FOUND",
    "FORBIDDEN",
    "PORTAL_AUTH_REQUIRED",
    "INTERNAL_ERROR",
]);

export function isToolsSandboxCodedError(err: unknown, hadExplicitSelection = false): boolean {
    if (isToolsSandboxError(err) || isToolsSandboxProviderError(err)) return true;
    const code = typeof (err as any)?.code === "string" ? (err as any).code.trim() : "";
    if (!code) return false;
    if (TOOLS_SANDBOX_SPECIFIC_ERROR_CODES.has(code)) return true;
    return hadExplicitSelection && (code === "INVALID_INPUT" || code === "FORBIDDEN" || code === "NOT_FOUND");
}

export interface ToolsSandboxErrorEnvelope {
    code: string;
    message: string;
    retryable?: boolean;
    retryAfterMs?: number;
    details?: Record<string, unknown>;
}

export function formatToolsSandboxError(err: unknown): ToolsSandboxErrorEnvelope {
    const anyErr = err as any;
    const rawCode = typeof anyErr?.code === "string" ? anyErr.code.trim() : "";
    const isRecognized = isToolsSandboxError(err)
        || isToolsSandboxProviderError(err)
        || TOOLS_SANDBOX_ALLOWED_ERROR_CODES.has(rawCode);

    if (!isRecognized || rawCode === "INTERNAL_ERROR") {
        return {
            code: "INTERNAL_ERROR",
            message: "An internal error occurred.",
        };
    }

    const message = err instanceof Error ? err.message : String(err);
    const retryable = typeof anyErr?.retryable === "boolean" ? anyErr.retryable : undefined;
    const retryAfterMs = typeof anyErr?.retryAfterMs === "number" && Number.isFinite(anyErr.retryAfterMs)
        ? anyErr.retryAfterMs
        : undefined;
    const details = anyErr?.details && typeof anyErr.details === "object" && !Array.isArray(anyErr.details)
        ? (anyErr.details as Record<string, unknown>)
        : undefined;
    return {
        code: rawCode,
        message,
        ...(retryable !== undefined ? { retryable } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(details !== undefined ? { details } : {}),
    };
}

export function assertKnownToolsSandboxArgs(
    spec: ToolsSandboxOperationSpec,
    args: unknown,
): Record<string, any> {
    if (args === undefined || args === null) return {};
    if (typeof args !== "object" || Array.isArray(args)) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: `${spec.operation} arguments must be a plain object.`,
        });
    }
    const allowed = new Set(spec.paramNames);
    const unknownKeys = Object.keys(args as Record<string, unknown>).filter((k) => !allowed.has(k));
    if (unknownKeys.length > 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: `Unknown field(s) for ${spec.operation}: ${unknownKeys.join(", ")}.`,
        });
    }
    return args as Record<string, any>;
}

// ─── Shared Operation Dispatcher ─────────────────────────────────────────────

export async function runToolsSandboxOperation(
    target: ToolsSandboxManagementService | Record<string, any>,
    spec: ToolsSandboxOperationSpec,
    caller: ToolsSandboxCallerPrincipal,
    rawArgs: Record<string, any> = {},
    signal?: AbortSignal,
): Promise<unknown> {
    const args = assertKnownToolsSandboxArgs(spec, rawArgs);
    const isService = Boolean(
        target
        && typeof target === "object"
        && (target as Record<PropertyKey, unknown>)[TOOLS_SANDBOX_MANAGEMENT_SERVICE_BRAND] === true,
    );
    switch (spec.operation) {
        case "listToolsSandboxProfiles": {
            const res = await (target as any).listToolsSandboxProfiles(
                caller,
                args.agentId !== undefined ? { agentId: args.agentId } : undefined,
            );
            if (res && typeof res === "object" && Array.isArray((res as any).profiles)) {
                return {
                    ...res,
                    profiles: (res as any).profiles.map((p: any) => (
                        p && typeof p === "object" ? toPublicToolsSandboxProfile(p) : p
                    )),
                };
            }
            return res;
        }
        case "getToolsSandboxDefaults":
            return (target as any).getToolsSandboxDefaults(caller);
        case "setToolsSandboxDefault":
            return (target as any).setToolsSandboxDefault(caller, {
                scope: args.scope,
                selection: args.selection,
            });
        case "createToolsSandbox":
            return (target as any).createToolsSandbox(
                caller,
                {
                    name: args.name,
                    profileId: args.profileId,
                    ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
                    idempotencyKey: args.idempotencyKey,
                },
                signal,
            );
        case "listToolsSandboxes":
            return (target as any).listToolsSandboxes(
                caller,
                args.includeDeleted !== undefined ? { includeDeleted: args.includeDeleted } : undefined,
            );
        case "getToolsSandbox": {
            const res = await (isService
                ? target.getToolsSandbox(caller, { sandboxId: args.sandboxId })
                : (target as any).getToolsSandbox(caller, args.sandboxId));
            if (res && typeof res === "object" && (res as any).profile && typeof (res as any).profile === "object") {
                return {
                    ...res,
                    profile: toPublicToolsSandboxProfile((res as any).profile),
                };
            }
            return res;
        }
        case "detachToolsSandboxSession":
            return (target as any).detachToolsSandboxSession(caller, {
                sandboxId: args.sandboxId,
                sessionId: args.sessionId,
                version: args.version,
            });
        case "deleteToolsSandbox":
            return (target as any).deleteToolsSandbox(caller, {
                sandboxId: args.sandboxId,
                version: args.version,
            });
        case "stopToolsSandboxCompute":
            return (target as any).stopToolsSandboxCompute(caller, {
                sandboxId: args.sandboxId,
                version: args.version,
                ...(args.originatingSessionId !== undefined ? { originatingSessionId: args.originatingSessionId } : {}),
            });
        case "restartToolsSandbox":
            return (target as any).restartToolsSandbox(caller, {
                sessionId: args.sessionId,
                ...(args.originatingSessionId !== undefined ? { originatingSessionId: args.originatingSessionId } : {}),
                ...(args.onlyIfStopped !== undefined ? { onlyIfStopped: args.onlyIfStopped } : {}),
            });
        case "retireToolsSandbox":
            return (target as any).retireToolsSandbox(caller, {
                sandboxId: args.sandboxId,
                version: args.version,
                ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
                ...(args.reason !== undefined ? { reason: args.reason } : {}),
            });
        case "listAdminContributions":
            return (target as any).listAdminContributions(caller);
        case "invokeAdminOperation":
            return (target as any).invokeAdminOperation(
                caller,
                {
                    operation: args.operation,
                    input: args.input ?? {},
                },
                signal,
            );
        default:
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Unsupported ToolsSandbox operation "${spec.operation}".`,
            });
    }
}

// ─── Agent Tool Factory ──────────────────────────────────────────────────────

/** What a management agent changes for other sessions of its owner. */
const OWNER_ONLY_OPERATIONS: ReadonlySet<string> = new Set([
    "setToolsSandboxDefault", "detachToolsSandboxSession", "deleteToolsSandbox",
]);

export interface CreateToolsSandboxToolsOptions {
    service: ToolsSandboxManagementService;
    resolveCaller: () => ToolsSandboxCallerPrincipal | Promise<ToolsSandboxCallerPrincipal>;
    /** Whether somebody besides the owner can write in the session of these tools. */
    hasOtherWriter?: () => Promise<boolean>;
    /** Default false (safe): admin and host AdminContribution tools are opted in only for management agents. */
    includeAdmin?: boolean;
    adminContributions?: readonly SerializableAdminContribution[];
}

function buildDynamicAdminTool(
    op: SerializableAdminContributionOperation,
    service: ToolsSandboxManagementService,
    resolveCaller: () => ToolsSandboxCallerPrincipal | Promise<ToolsSandboxCallerPrincipal>,
): Tool<any> {
    const toolName = normalizeAdminOperationKey(op.name);
    return defineTool(toolName, {
        description: op.summary,
        parameters: op.inputSchema as Record<string, unknown>,
        handler: async (args: Record<string, unknown> = {}) => {
            try {
                const caller = await resolveCaller();
                const res = await service.invokeAdminOperation(caller, {
                    operation: op.name,
                    input: args ?? {},
                });
                return JSON.stringify(res);
            } catch (err) {
                return JSON.stringify(formatToolsSandboxError(err));
            }
        },
    });
}

export function createToolsSandboxTools(options: CreateToolsSandboxToolsOptions): Tool<any>[] {
    const includeAdmin = options.includeAdmin === true;
    const tools: Tool<any>[] = [];

    for (const spec of TOOLS_SANDBOX_OPERATION_SPECS) {
        if (!spec.agentExposed) continue;
        if (spec.admin && !includeAdmin) continue;
        tools.push(defineTool(spec.toolName, {
            description: spec.description,
            parameters: spec.parameters as unknown as Record<string, unknown>,
            handler: async (args: Record<string, unknown> = {}) => {
                try {
                    // Asked at the call: a share can be given during the turn.
                    if (OWNER_ONLY_OPERATIONS.has(spec.operation) && await options.hasOtherWriter?.()) {
                        throw new ToolsSandboxError({
                            code: "FORBIDDEN",
                            retryable: false,
                            message: "Another person can write in this session. The owner can do this on the Sandboxes page.",
                        });
                    }
                    const caller = await options.resolveCaller();
                    const result = await runToolsSandboxOperation(options.service, spec, caller, args ?? {});
                    return JSON.stringify(result);
                } catch (err) {
                    return JSON.stringify(formatToolsSandboxError(err));
                }
            },
        }));
    }

    if (includeAdmin) {
        const contributions = options.adminContributions ?? options.service.adminRegistry.listSerializable();
        for (const contribution of contributions) {
            for (const op of contribution.operations) {
                tools.push(buildDynamicAdminTool(op, options.service, options.resolveCaller));
            }
        }
    }

    return tools;
}
