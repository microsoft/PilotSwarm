import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpPresetStore, validateMcpPresets, createMcpPresetTool } from "../../dist/mcp-presets.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { WebPilotSwarmManagementClient } from "../../dist/web/web-management-client.js";

const preset = (id = "test") => ({ id, name: "Demo", serverName: "configured-mcp", toolName: "connect",
    arguments: { request: { operation: "Connect", database: "Demo" } }, enabledByDefault: true });
const user = { principal: { provider: "test", subject: "alice" }, isAdmin: false };
test("invalid or unauthorized updates fail before storage; scoped calls carry only the trusted identity", async () => {
    const calls = [];
    const store = new McpPresetStore({ query: async (...args) => { calls.push(args); return { rows: [{ result: { revision: "1", presets: [preset()] } }] }; } }, "test");
    const update = { scope: "user", expectedRevision: "0", presets: [preset()] };
    await assert.rejects(store.update(user, { ...update, scope: "shared" }), { status: 403 });
    await assert.rejects(store.update({ principal: null, isAdmin: true }, update), { status: 403 });
    for (const invalid of [{ scope: "other" }, { expectedRevision: "-1" }, { expectedRevision: "9223372036854775807" },
        { presets: [preset(), preset()] }, { presets: [{ ...preset(), arguments: [] }] },
        { presets: [{ ...preset(), serverName: "x;run" }] }, { presets: [{ ...preset(), metadata: { huge: "x".repeat(17000) } }] }]) {
        await assert.rejects(store.update(user, { ...update, ...invalid }), { status: 400 });
    }
    assert.equal(calls.length, 0);
    await store.update(user, update);
    assert.deepEqual(calls[0][1].slice(0, 5), ["test", "alice", false, "user", "0"]);
    assert.deepEqual(validateMcpPresets([{ ...preset(), command: "untrusted", owner: "bob" }]), [preset()]);
    const conflicts = new McpPresetStore({ query: async () => { throw new Error("MCP_PRESET_CONFLICT: stale"); } }, "test");
    await assert.rejects(conflicts.update(user, update), { status: 409, code: "MCP_PRESET_CONFLICT" });
});
test("default tool resolves the session owner, returns enabled presets by scope, and never opens a connection", async () => {
    const requests = [];
    const catalog = { shared: { revision: "1", presets: [preset("shared")] },
        user: { revision: "1", presets: [preset("alice"), { ...preset("manual"), enabledByDefault: false }] } };
    const tool = createMcpPresetTool({
        owner: async id => { assert.equal(id, "durable-session"); return user.principal; },
        read: async owner => { requests.push(owner); return catalog; },
    });
    await assert.rejects(tool.handler({}, { sessionId: "spoofed" }), { status: 403 });
    const result = JSON.parse(await tool.handler({}, { durableSessionId: "durable-session" }));
    assert.deepEqual(requests, [user.principal]);
    assert.deepEqual(result.presets.map(p => [p.id, p.scope]), [["shared", "shared"], ["alice", "user"]]);
    assert.equal(result.connected, false);
});
test("ordinary and named agents inherit the catalog tool without granting an MCP server", async () => {
    const root = mkdtempSync(join(tmpdir(), "ps-mcp-presets-"));
    const worker = new PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true, sessionStateDir: join(root, "sessions") });
    try {
        const tool = createMcpPresetTool({ owner: async () => user.principal, read: async () => ({
            shared: { revision: "0", presets: [] }, user: { revision: "1", presets: [preset()] },
        }) });
        worker.registerTools([tool]);
        const inherited = worker.sessionManager.workerDefaults.frameworkBaseToolNames;
        assert.ok(inherited.includes("list_mcp_presets"));
        for (const extra of [[], ["read_repository"]]) {
            const admitted = worker.sessionManager._resolveTools({}, { toolNames: [...inherited, ...extra] });
            const entry = admitted.find(t => t.name === "list_mcp_presets");
            assert.ok(entry);
            assert.equal(JSON.parse(await entry.handler({}, { durableSessionId: "owned-session" })).presets[0].id, "test");
        }
        assert.deepEqual(worker.baseMcpServers, {});
    } finally { await worker.sessionManager.shutdown(); rmSync(root, { recursive: true, force: true }); }
});
test("web management cannot send a caller-supplied principal or admin override", async () => {
    const calls = [];
    const client = new WebPilotSwarmManagementClient({ apiUrl: "https://example.invalid" });
    client._api.call = async (...args) => { calls.push(args); return {}; };
    await client.listMcpPresets({ principal: { provider: "fake", subject: "bob" }, isAdmin: true });
    await client.setMcpPresets({ principal: { provider: "fake", subject: "bob" }, isAdmin: true },
        { scope: "user", expectedRevision: "0", presets: [preset()] });
    assert.deepEqual(calls, [["listMcpPresets"], ["setMcpPresets", { scope: "user", expectedRevision: "0", presets: [preset()] }]]);
});
