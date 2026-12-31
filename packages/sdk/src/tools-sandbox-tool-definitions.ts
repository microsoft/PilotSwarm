/**
 * Checks of the tool definitions that a sandbox image brings (`agentTools` and `mcpTools`).
 *
 * One wrong definition is a problem of one tool, so it is reported and never stops a session. Only an offer that is too
 * large as a whole is refused, because every turn would have to read it.
 */
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
    ToolsSandboxError,
    canonicalizeJsonRfc8785,
    isValidToolsSandboxIdentifier,
    stripUndefinedSchemaFields,
    type CatalogToolDescriptor,
    type ToolsSandboxExecutorCapabilities,
} from "./tools-sandbox.js";
import { reservedPlatformToolNames } from "./reserved-tool-names.js";
// The router imports this module too. Both sides use the names of the other only inside functions.
import { isBuiltInToolName } from "./tools-sandbox-routing.js";

/** Largest JSON size of one definition: its name, description and input fields. */
export const TOOLS_SANDBOX_MAX_TOOL_DEFINITION_BYTES = 16 * 1024;
export const TOOLS_SANDBOX_MAX_TOOL_DESCRIPTION_BYTES = 8 * 1024;
/** Limits of `agentTools` and `mcpTools` together. */
export const TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS = 256;
export const TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES = 512 * 1024;

export interface ToolsSandboxToolDefinitionProblem {
    readonly name: string;
    /** The MCP server of the tool; absent for an agent tool. */
    readonly server?: string;
    readonly reason: string;
}

export interface ToolsSandboxToolOffer {
    readonly agentTools: readonly CatalogToolDescriptor[];
    readonly mcpTools: Readonly<Record<string, readonly CatalogToolDescriptor[]>>;
    readonly problems: readonly ToolsSandboxToolDefinitionProblem[];
}

let schemaCheckers: Array<{ validateSchema(schema: object): unknown }> | undefined;

/** True for a schema of draft 7 or 2020-12. `$schema` is ignored: many tools name a draft that they do not use. */
function isJsonSchema(schema: Record<string, unknown>): boolean {
    const options = { strict: false, logger: false, validateFormats: false } as const;
    schemaCheckers ??= [new Ajv2020(options), new Ajv(options)];
    const { $schema: _ignored, ...rest } = schema;
    return schemaCheckers.some((checker) => checker.validateSchema(rest) === true);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** What is wrong with one definition; null when it can be used. */
export function findToolsSandboxToolDefinitionProblem(
    desc: unknown,
    options: { readonly schemaOptional?: boolean } = {},
): string | null {
    if (!isRecord(desc) || typeof desc.name !== "string" || desc.name.length === 0) return "has no name";
    if (!isValidToolsSandboxIdentifier(desc.name)) return "has a name that is not a valid ToolsSandbox identifier";
    if (desc.description !== undefined && typeof desc.description !== "string") return "has a description that is not a text";
    if (Buffer.byteLength(desc.description ?? "", "utf8") > TOOLS_SANDBOX_MAX_TOOL_DESCRIPTION_BYTES) {
        return `has a description of more than ${TOOLS_SANDBOX_MAX_TOOL_DESCRIPTION_BYTES} bytes`;
    }
    if (desc.executionClass !== undefined && desc.executionClass !== "read" && desc.executionClass !== "write") {
        return "has an executionClass that is not \"read\" or \"write\"";
    }
    const schema = desc.inputSchema ?? desc.parameters;
    try {
        // The size comes first: it bounds the depth that the later steps walk.
        if (jsonBytes(desc) > TOOLS_SANDBOX_MAX_TOOL_DEFINITION_BYTES) {
            return `has a definition of more than ${TOOLS_SANDBOX_MAX_TOOL_DEFINITION_BYTES} bytes`;
        }
        if ((schema === undefined || schema === null) && options.schemaOptional) return null;
        if (!isRecord(schema) || schema.type !== "object") return "has no JSON Schema of type \"object\" for its input";
        // In the form of the catalog, so that a schema that passes here is not too deep there.
        canonicalizeJsonRfc8785([{ name: desc.name, inputSchema: stripUndefinedSchemaFields(schema) }]);
        return isJsonSchema(schema) ? null : "has an input schema that is not a valid JSON Schema";
    } catch (error) {
        return `has an input schema that cannot be read (${error instanceof Error ? error.message : String(error)})`;
    }
}

/**
 * Split an offer into the definitions that can be used and the problems. Throws `INVALID_INPUT` only if the offer is not a
 * list, or if all definitions together are above a limit. A provider can call this to show an administrator the same result.
 */
export function checkToolsSandboxToolOffer(
    capabilities: Pick<ToolsSandboxExecutorCapabilities, "agentTools" | "mcpTools"> | null | undefined,
): ToolsSandboxToolOffer {
    const refuse = (message: string, details?: Record<string, unknown>): never => {
        throw new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message, ...(details ? { details } : {}) });
    };
    const rawAgentTools: unknown = capabilities?.agentTools ?? [];
    if (!Array.isArray(rawAgentTools)) {
        return refuse("executorCapabilities.agentTools must be an array of tool descriptors when supplied.");
    }
    const rawServers = Object.entries(capabilities?.mcpTools ?? {})
        .filter((entry): entry is [string, CatalogToolDescriptor[]] => Array.isArray(entry[1]));

    const all: unknown[] = [...rawAgentTools, ...rawServers.flatMap(([, tools]) => tools)];
    if (all.length > TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS) {
        return refuse(`The sandbox offers ${all.length} agent and MCP tools; at most ${TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS} are allowed. `
            + "Offer fewer tools in the sandbox profile.", { toolCount: all.length, maxTools: TOOLS_SANDBOX_MAX_TOOL_DEFINITIONS });
    }
    let bytes = 0;
    // A definition that has no JSON form counts as wrong below, so it adds nothing here.
    for (const desc of all) try { bytes += jsonBytes(desc); } catch { /* reported as a problem of this tool */ }
    if (bytes > TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES) {
        return refuse(`The definitions of all agent and MCP tools of the sandbox have ${bytes} bytes; at most `
            + `${TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES} are allowed. Offer fewer tools or shorten their descriptions.`,
        { bytes, maxBytes: TOOLS_SANDBOX_MAX_ALL_TOOL_DEFINITIONS_BYTES });
    }

    const problems: ToolsSandboxToolDefinitionProblem[] = [];
    const reserved = reservedPlatformToolNames();
    const check = (tools: readonly CatalogToolDescriptor[], server?: string): CatalogToolDescriptor[] => {
        const counts = new Map<unknown, number>();
        for (const desc of tools) counts.set(desc?.name, (counts.get(desc?.name) ?? 0) + 1);
        const reported = new Set<string>();
        return tools.filter((desc) => {
            const reason = findToolsSandboxToolDefinitionProblem(desc, { schemaOptional: server !== undefined })
                ?? (reserved.has(desc.name) || isBuiltInToolName(desc.name) ? "has the name of a platform or built-in tool" : null)
                ?? (counts.get(desc.name)! > 1 ? "is defined more than once" : null);
            if (reason === null) return true;
            const name = typeof desc?.name === "string" && desc.name.length > 0 ? desc.name : "(no name)";
            if (!reported.has(name)) problems.push({ name, ...(server !== undefined ? { server } : {}), reason });
            reported.add(name);
            return false;
        });
    };
    return {
        agentTools: check(rawAgentTools),
        mcpTools: Object.fromEntries(rawServers.map(([server, tools]) => [server, check(tools, server)])),
        problems,
    };
}
