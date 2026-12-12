import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { jsonResult, withToolErrors } from "../util/respond.js";

export function registerMcpPresetTools(server: McpServer, ctx: ServerContext) {
    const viewer = { principal: null, isAdmin: false };
    server.registerTool("list_mcp_presets", {
        description: "List shared and your personal MCP connection presets, including semantic models. Web mode derives your identity from authentication. Direct mode lists shared presets only. No server grant or live connection is created.",
        inputSchema: {},
    }, withToolErrors(async () => jsonResult(await ctx.mgmt.listMcpPresets(viewer))));
    server.registerTool("set_mcp_presets", {
        description: "Replace one scope of MCP connection presets using the revision from list_mcp_presets. Shared edits require resource administrator authorization. Personal edits affect only the authenticated user. Does not install servers or grant access.",
        inputSchema: {
            scope: z.enum(["user", "shared"]),
            expected_revision: z.string(),
            presets: z.array(z.object({
                id: z.string(), name: z.string(), serverName: z.string(), toolName: z.string(),
                arguments: z.record(z.string(), z.unknown()), enabledByDefault: z.boolean(),
                metadata: z.record(z.string(), z.unknown()).optional(),
            })).max(50),
        },
    }, withToolErrors(async ({ scope, expected_revision, presets }) => jsonResult(await ctx.mgmt.setMcpPresets(viewer,
        { scope, expectedRevision: expected_revision, presets }))));
}
