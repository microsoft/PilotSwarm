import type { PermissionRequestResult } from "@github/copilot-sdk";

type PermissionRequestLike = {
    kind?: string;
    canOfferSessionApproval?: unknown;
    commands?: Array<{ identifier?: unknown }>;
    serverName?: unknown;
    toolName?: unknown;
};

type SessionApproval =
    | { kind: "commands"; commandIdentifiers: string[] }
    | { kind: "read" }
    | { kind: "write" }
    | { kind: "mcp"; serverName: string; toolName: string | null }
    | { kind: "mcp-sampling"; serverName: string }
    | { kind: "memory" }
    | { kind: "custom-tool"; toolName: string };

function stringOrNull(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function uniqueStrings(values: string[]): string[] {
    return Array.from(new Set(values));
}

function shellCommandIdentifiers(request: PermissionRequestLike): string[] {
    if (!Array.isArray(request.commands)) return [];
    return uniqueStrings(
        request.commands
            .map((command) => stringOrNull(command?.identifier))
            .filter((identifier): identifier is string => Boolean(identifier)),
    );
}

/**
 * The MCP method that an MCP permission request names. Copilot runtime 1.0.112 sends its tool name
 * `<server>-<method>` as `toolName`; earlier runtimes sent the bare method. The prompt request, when the runtime
 * sends one, carries the bare method and settles a method whose own name starts with `<server>-`. Without a prompt,
 * a name that starts with `<server>-` is read as the runtime's prefixed form.
 */
export function mcpPermissionMethod(request?: PermissionRequestLike, invocation?: unknown): string | null {
    const toolName = stringOrNull(request?.toolName);
    if (!toolName) return null;
    const serverName = stringOrNull(request?.serverName);
    const prompt = (invocation as { promptRequest?: PermissionRequestLike } | null | undefined)?.promptRequest;
    if (serverName && prompt?.kind === "mcp" && prompt.serverName === serverName) {
        const method = stringOrNull(prompt.toolName);
        if (method && (toolName === method || toolName === `${serverName}-${method}`)) return method;
    }
    return serverName && toolName.startsWith(`${serverName}-`) ? stringOrNull(toolName.slice(serverName.length + 1)) : toolName;
}

export function sessionApprovalForPermissionRequest(request?: PermissionRequestLike): SessionApproval | null {
    if (!request || typeof request !== "object") return null;

    switch (request.kind) {
        case "shell":
            return {
                kind: "commands",
                commandIdentifiers: shellCommandIdentifiers(request),
            };
        case "read":
            return { kind: "read" };
        case "write":
            return { kind: "write" };
        case "mcp": {
            const serverName = stringOrNull(request.serverName);
            if (!serverName) return null;
            return {
                kind: "mcp",
                serverName,
                toolName: stringOrNull(request.toolName),
            };
        }
        case "mcp-sampling": {
            const serverName = stringOrNull(request.serverName);
            return serverName ? { kind: "mcp-sampling", serverName } : null;
        }
        case "memory":
            return { kind: "memory" };
        case "custom-tool": {
            const toolName = stringOrNull(request.toolName);
            return toolName ? { kind: "custom-tool", toolName } : null;
        }
        default:
            return null;
    }
}

export function approvePermissionForSession(request?: PermissionRequestLike): PermissionRequestResult {
    // Runtime 1.0.112 re-validates a shell script after session approval and
    // refuses the retry when the command carries inline code. Headless
    // workers can still approve each actual request automatically.
    if (request?.kind === "shell" || request?.canOfferSessionApproval === false) return { kind: "approve-once" } as PermissionRequestResult;
    const approval = sessionApprovalForPermissionRequest(request);
    if (!approval) return { kind: "approve-once" } as PermissionRequestResult;
    return {
        kind: "approve-for-session",
        approval,
    } as PermissionRequestResult;
}
