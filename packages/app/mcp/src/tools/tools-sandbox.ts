import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
    TOOLS_SANDBOX_OPERATION_SPECS,
    TOOLS_SANDBOX_SELECTION_SCHEMA,
    assertAdminContributionsNoCollisions,
    formatToolsSandboxError,
    normalizeAdminOperationKey,
    runToolsSandboxOperation,
    type SessionOwnerInfo,
    type ToolsSandboxCallerPrincipal,
    type ToolsSandboxJsonSchemaProperty,
} from "pilotswarm-sdk";
import type { ServerContext } from "../context.js";
import { jsonResult, errorResult } from "../util/respond.js";

/**
 * Convert a shared JSON Schema property from `TOOLS_SANDBOX_OPERATION_SPECS`
 * or an `AdminContributionOperation.inputSchema` into a Zod validator so MCP
 * never hand-copies a second schema.
 */
export function jsonSchemaPropertyToZod(schema: ToolsSandboxJsonSchemaProperty | Record<string, any> | undefined): z.ZodTypeAny {
    if (!schema || typeof schema !== "object") return z.unknown();

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        const variants = schema.anyOf.map((s: any) => jsonSchemaPropertyToZod(s));
        const base = variants.length === 1
            ? variants[0]
            : z.union(variants as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);
        return schema.description ? base.describe(schema.description) : base;
    }

    const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
    let out: z.ZodTypeAny;

    if (type === "null") {
        out = z.null();
    } else if (type === "boolean") {
        out = z.boolean();
    } else if (type === "integer" || type === "number") {
        let num = type === "integer" ? z.number().int() : z.number();
        if (typeof schema.minimum === "number") num = num.min(schema.minimum);
        if (typeof schema.maximum === "number") num = num.max(schema.maximum);
        out = num;
    } else if (type === "string") {
        if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((v: unknown) => typeof v === "string")) {
            out = z.enum(schema.enum as [string, ...string[]]);
        } else {
            let str = z.string();
            if (typeof schema.minLength === "number") str = str.min(schema.minLength);
            if (typeof schema.maxLength === "number") str = str.max(schema.maxLength);
            out = str;
        }
    } else if (type === "array") {
        let arr = z.array(jsonSchemaPropertyToZod(schema.items));
        if (typeof schema.minItems === "number") arr = arr.min(schema.minItems);
        out = arr;
    } else if (type === "object") {
        if (schema.properties && typeof schema.properties === "object") {
            const req = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
            const shape: Record<string, z.ZodTypeAny> = {};
            for (const [k, prop] of Object.entries(schema.properties)) {
                const field = jsonSchemaPropertyToZod(prop as ToolsSandboxJsonSchemaProperty);
                shape[k] = req.has(k) ? field : field.optional();
            }
            const obj = z.object(shape);
            out = schema.additionalProperties === false ? obj.strict() : obj.passthrough();
        } else {
            out = z.record(z.string(), z.unknown());
        }
    } else {
        out = z.unknown();
    }

    if (schema.nullable === true) out = out.nullable();
    if (typeof schema.description === "string" && schema.description) out = out.describe(schema.description);
    return out;
}

export function jsonObjectSchemaToStrictZod(schema: { properties?: Readonly<Record<string, any>>; required?: readonly string[]; additionalProperties?: boolean } | undefined): z.ZodObject<any> {
    const req = new Set<string>(Array.isArray(schema?.required) ? schema!.required : []);
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
        const field = jsonSchemaPropertyToZod(prop);
        shape[key] = req.has(key) ? field : field.optional();
    }
    const obj = z.object(shape);
    // Reject unknown top-level keys on MCP identically to Web API and Agent Tools.
    return schema?.additionalProperties === true ? obj.passthrough() : obj.strict();
}

export function toolsSandboxSelectionZod(): z.ZodTypeAny {
    return jsonSchemaPropertyToZod(TOOLS_SANDBOX_SELECTION_SCHEMA);
}

/**
 * Resolve explicit direct-mode session owner when configured.
 * Never invents an operator identity.
 */
export function resolveDirectModeOwner(ctx: ServerContext): SessionOwnerInfo | undefined {
    if (ctx.toolsSandboxCaller) {
        const email = ctx.toolsSandboxCaller.email?.trim() || undefined;
        return {
            provider: ctx.toolsSandboxCaller.provider,
            subject: ctx.toolsSandboxCaller.subject,
            ...(email ? { email } : {}),
            displayName: ctx.toolsSandboxCaller.displayName ?? null,
        };
    }
    const provider = process.env.PILOTSWARM_MCP_ACTOR_PROVIDER?.trim();
    const subject = process.env.PILOTSWARM_MCP_ACTOR_SUBJECT?.trim();
    if (provider && subject) {
        const email = process.env.PILOTSWARM_MCP_ACTOR_EMAIL?.trim() || undefined;
        const displayName = process.env.PILOTSWARM_MCP_ACTOR_NAME?.trim() || null;
        return { provider, subject, ...(email ? { email } : {}), displayName };
    }
    return undefined;
}

/**
 * Resolve caller principal for ToolsSandbox calls.
 * - Web mode: server ignores this placeholder and derives identity/role from HTTP auth.
 * - Direct mode: follows features.ts / motd.ts convention — requires explicit
 *   PILOTSWARM_MCP_ACTOR_PROVIDER + PILOTSWARM_MCP_ACTOR_SUBJECT (or test-injected
 *   ctx.toolsSandboxCaller), and requires PILOTSWARM_MCP_SANDBOX_ADMIN=true for admin.
 *   Never invents a fake administrator principal.
 */
function resolveMcpToolsSandboxCaller(ctx: ServerContext): ToolsSandboxCallerPrincipal {
    const adminScope = ctx.authz?.adminScope === "cluster" ? "cluster" : "unrestricted";
    if (ctx.webMode) {
        return {
            provider: "web",
            subject: "authenticated",
            isAdmin: ctx.admin,
            adminScope,
            roles: ctx.admin ? ["admin"] : ["user"],
        };
    }
    if (ctx.toolsSandboxCaller) return ctx.toolsSandboxCaller;
    const provider = process.env.PILOTSWARM_MCP_ACTOR_PROVIDER?.trim();
    const subject = process.env.PILOTSWARM_MCP_ACTOR_SUBJECT?.trim();
    if (!provider || !subject) {
        throw Object.assign(
            new Error(
                "Direct-mode ToolsSandbox operations require explicit PILOTSWARM_MCP_ACTOR_PROVIDER and PILOTSWARM_MCP_ACTOR_SUBJECT (or use --api-url).",
            ),
            { code: "PORTAL_AUTH_REQUIRED", status: 401 },
        );
    }
    const email = process.env.PILOTSWARM_MCP_ACTOR_EMAIL?.trim() || undefined;
    const displayName = process.env.PILOTSWARM_MCP_ACTOR_NAME?.trim() || null;
    const isAdmin = ctx.admin && process.env.PILOTSWARM_MCP_SANDBOX_ADMIN === "true";
    return {
        provider,
        subject,
        ...(email ? { email } : {}),
        displayName,
        isAdmin,
        adminScope,
        roles: isAdmin ? ["admin"] : ["user"],
    };
}

function sandboxErrorResult(err: unknown) {
    const env = formatToolsSandboxError(err);
    return errorResult(env.message, {
        code: env.code,
        message: env.message,
        ...(env.retryable !== undefined ? { retryable: env.retryable } : {}),
        ...(env.retryAfterMs !== undefined ? { retryAfterMs: env.retryAfterMs } : {}),
        ...(env.details !== undefined ? { details: env.details } : {}),
    });
}

/**
 * Register built-in ToolsSandbox management tools on the MCP server.
 */
export function registerToolsSandboxTools(server: McpServer, ctx: ServerContext): void {
    for (const spec of TOOLS_SANDBOX_OPERATION_SPECS) {
        if (spec.admin && !ctx.admin) continue;
        // stop_tools_sandbox_compute and restart_tools_sandbox are on MCP as a person's action: they
        // forward originatingSessionId when present, so agent callers are refused.
        if (!(spec.mcpExposed ?? spec.agentExposed)) continue;
        const inputSchema = jsonObjectSchemaToStrictZod(spec.parameters);
        server.registerTool(
            spec.toolName,
            {
                title: spec.toolName.replaceAll("_", " "),
                description: spec.description,
                inputSchema,
            },
            async (args: Record<string, unknown>) => {
                try {
                    const caller = resolveMcpToolsSandboxCaller(ctx);
                    if (!ctx.webMode && spec.admin && !caller.isAdmin) {
                        throw Object.assign(
                            new Error("Direct-mode ToolsSandbox admin operations require PILOTSWARM_MCP_SANDBOX_ADMIN=true."),
                            { code: "FORBIDDEN", status: 403 },
                        );
                    }
                    const effectiveArgs =
                        ["stopToolsSandboxCompute", "restartToolsSandbox"].includes(spec.operation) && ctx.originatingSessionId
                            ? { ...(args ?? {}), originatingSessionId: ctx.originatingSessionId }
                            : (args ?? {});
                    const result = await runToolsSandboxOperation(ctx.mgmt as any, spec, caller, effectiveArgs);
                    return jsonResult(result);
                } catch (err: unknown) {
                    return sandboxErrorResult(err);
                }
            },
        );
    }
}

/**
 * Register startup-provided host AdminContribution tools LAST, after asserting
 * zero collisions against every tool actually registered on this MCP server.
 */
export function registerAdminContributionTools(
    server: McpServer,
    ctx: ServerContext,
    registeredToolNames: ReadonlySet<string>,
): void {
    if (!ctx.admin || !Array.isArray(ctx.adminContributions) || ctx.adminContributions.length === 0) {
        return;
    }
    assertAdminContributionsNoCollisions(ctx.adminContributions, registeredToolNames);
    for (const contribution of ctx.adminContributions) {
        for (const op of contribution.operations) {
            const toolName = normalizeAdminOperationKey(op.name);
            const inputSchema = jsonObjectSchemaToStrictZod(op.inputSchema as any);
            server.registerTool(
                toolName,
                {
                    title: toolName.replaceAll("_", " "),
                    description: op.summary,
                    inputSchema,
                },
                async (args: Record<string, unknown>) => {
                    try {
                        const caller = resolveMcpToolsSandboxCaller(ctx);
                        if (!ctx.webMode && !caller.isAdmin) {
                            throw Object.assign(
                                new Error("Direct-mode host admin operations require PILOTSWARM_MCP_SANDBOX_ADMIN=true."),
                                { code: "FORBIDDEN", status: 403 },
                            );
                        }
                        const result = await (ctx.mgmt as any).invokeAdminOperation(caller, {
                            operation: op.name,
                            input: args ?? {},
                        });
                        return jsonResult(result);
                    } catch (err: unknown) {
                        return sandboxErrorResult(err);
                    }
                },
            );
        }
    }
}
