import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { McpPresetStore, createMcpPresetTool } from "../../src/mcp-presets.ts";
import { mcpPresetsMigration } from "../../src/migrations/mcp-presets-0106.ts";
import { DATABASE_URL, testTime } from "../helpers/local-env.js";

const schema = `ps_test_mcp_presets_${randomUUID().replaceAll("-", "")}`;
const pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: testTime.ms(3000), max: 4 });
const store = new McpPresetStore(pool, schema);
const viewer = (subject, isAdmin = false) => ({ principal: { provider: "test", subject }, isAdmin });
const preset = id => ({ id, name: "Demo", serverName: "configured-mcp", toolName: "connection",
    arguments: { request: { operation: "Connect" } }, enabledByDefault: true });
let created = false;
beforeAll(async () => {
    await pool.query(`CREATE SCHEMA "${schema}"`); created = true;
    await pool.query(mcpPresetsMigration(schema));
    await pool.query(mcpPresetsMigration(schema));
});
afterAll(async () => {
    if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await pool.end();
});
describe("durable personal and shared MCP presets", () => {
    it("isolates two users and returns shared presets to everyone without granting shared write", async () => {
        const alice = viewer("alice"), bob = viewer("bob"), admin = viewer("admin", true);
        await store.update(alice, { scope: "user", expectedRevision: "0", presets: [preset("alice-model")] });
        expect((await store.read(bob)).user.presets).toEqual([]);
        await store.update(bob, { scope: "user", expectedRevision: "0", presets: [preset("bob-model")] });
        await expect(store.update(alice, { scope: "shared", expectedRevision: "0", presets: [preset("shared")] })).rejects.toMatchObject({ status: 403 });
        await store.update(admin, { scope: "shared", expectedRevision: "0", presets: [preset("shared")] });
        expect((await store.read(alice)).user.presets[0].id).toBe("alice-model");
        expect((await store.read(bob)).user.presets[0].id).toBe("bob-model");
        expect((await store.read(bob)).shared.presets[0].id).toBe("shared");
        expect((await store.read({ principal: null, isAdmin: false })).user.presets).toEqual([]);
        const reloaded = new McpPresetStore(pool, schema);
        expect(await reloaded.read(alice)).toEqual(await store.read(alice));
        const tool = createMcpPresetTool({ owner: async id => id === "alice-session" ? alice.principal : bob.principal,
            read: principal => reloaded.read({ principal, isAdmin: false }) });
        const list = async sessionId => JSON.parse(await tool.handler({}, { durableSessionId: sessionId })).presets.map(entry => entry.id);
        expect(await list("alice-session")).toEqual(["shared", "alice-model"]);
        expect(await list("bob-session")).toEqual(["shared", "bob-model"]);
        await store.update(alice, { scope: "user", expectedRevision: "1", presets: [{ ...preset("alice-model"), enabledByDefault: false }] });
        expect(await list("alice-session")).toEqual(["shared"]);
        expect(await list("bob-session")).toEqual(["shared", "bob-model"]);
        await expect(pool.query(`SELECT "${schema}".cms_mcp_presets_write('test','alice',false,'shared',1,'[]')`))
            .rejects.toThrow("MCP_PRESET_FORBIDDEN");
    });
    it("serializes concurrent first writes and prevents stale resurrection after removal", async () => {
        const owner = viewer("concurrent");
        const outcomes = await Promise.allSettled(["a", "b"].map(id =>
            store.update(owner, { scope: "user", expectedRevision: "0", presets: [preset(id)] })));
        expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
        expect(outcomes.find(result => result.status === "rejected").reason).toMatchObject({ status: 409 });
        const saved = (await store.read(owner)).user;
        expect(saved.revision).toBe("1");
        await store.update(owner, { scope: "user", expectedRevision: "1", presets: [] });
        await expect(store.update(owner, { scope: "user", expectedRevision: "1", presets: saved.presets })).rejects.toMatchObject({ status: 409 });
        expect((await store.read(owner)).user).toEqual({ revision: "2", presets: [] });
    });
});
