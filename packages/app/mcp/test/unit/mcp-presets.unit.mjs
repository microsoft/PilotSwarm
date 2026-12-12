import test from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerMcpPresetTools } from "../../dist/src/tools/mcp-presets.js";

test("MCP preset tools preserve revisions and never manufacture a viewer or administrator", async () => {
    const calls = [];
    const server = new McpServer({ name: "preset-test", version: "1.0.0" });
    registerMcpPresetTools(server, { mgmt: {
        listMcpPresets: async viewer => { calls.push(["list", viewer]); return {}; },
        setMcpPresets: async (viewer, input) => { calls.push(["set", viewer, input]); return { revision: "9" }; },
    } });
    const client = new Client({ name: "preset-client", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
        await server.connect(serverSide); await client.connect(clientSide);
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["list_mcp_presets", "set_mcp_presets"]);
        await client.callTool({ name: "list_mcp_presets", arguments: {} });
        const result = await client.callTool({ name: "set_mcp_presets", arguments: {
            scope: "shared", expected_revision: "8", presets: [], isAdmin: true,
        } });
        assert.ok(!result.isError);
        assert.deepEqual(calls, [["list", { principal: null, isAdmin: false }],
            ["set", { principal: null, isAdmin: false }, { scope: "shared", expectedRevision: "8", presets: [] }]]);
        const invalid = await client.callTool({ name: "set_mcp_presets", arguments: { scope: "shared", presets: [] } });
        assert.equal(invalid.isError, true); assert.equal(calls.length, 2);
    } finally { await client.close(); await server.close(); }
});
