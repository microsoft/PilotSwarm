import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { PortalRuntime } from "../runtime.js";
import { createApiRouter } from "../api/router.js";
import { ApiClient, HttpApiTransport } from "pilotswarm-sdk/api";
import { McpPresetError } from "pilotswarm-sdk";

test("MCP catalog API uses server-derived identity and admin authorization, even without ownership enforcement", async () => {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false };
    runtime._recordAudit = () => {};
    const calls = [];
    const collections = new Map();
    const read = key => collections.get(key) || { revision: "0", presets: [] };
    runtime.transport = {
        listMcpPresets: async viewer => ({ shared: read("shared"), user: read(viewer.principal.subject), canManageShared: viewer.isAdmin }),
        setMcpPresets: async (viewer, input) => {
            calls.push([viewer, input]);
            if (input.scope === "shared" && !viewer.isAdmin) throw new McpPresetError("MCP_PRESET_FORBIDDEN", "Administrator required", 403);
            const key = input.scope === "shared" ? "shared" : viewer.principal.subject;
            if (input.expectedRevision !== read(key).revision) throw new McpPresetError("MCP_PRESET_CONFLICT", "Reload models", 409);
            const result = { revision: String(Number(read(key).revision) + 1), presets: input.presets };
            collections.set(key, result); return result;
        },
    };
    const app = express(); app.use(express.json());
    app.use("/api/v1", createApiRouter({ runtime, requireAuth: (req, res, next) => {
        const subject = req.headers["x-actor"];
        if (!["alice", "bob", "admin"].includes(subject)) return res.status(401).json({ ok: false });
        req.auth = { principal: { provider: "test", subject }, authorization: { role: subject === "admin" ? "admin" : "user" } }; next();
    } }));
    const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const apiUrl = `http://127.0.0.1:${server.address().port}`;
    const api = actor => new ApiClient({ apiUrl, fetchImpl: (url, opts) => fetch(url, { ...opts, headers: { ...opts.headers, "x-actor": actor } }) });
    const alice = new HttpApiTransport({ api: api("alice") }), bob = new HttpApiTransport({ api: api("bob") }), admin = api("admin");
    const entry = { id: "demo", name: "Demo", serverName: "mcp", toolName: "connect", arguments: {}, enabledByDefault: true };
    try {
        await alice.setMcpPresets({ scope: "user", expectedRevision: "0", presets: [entry],
            principal: { provider: "test", subject: "bob" }, isAdmin: true });
        assert.equal(calls[0][0].principal.subject, "alice"); assert.equal(calls[0][0].isAdmin, false);
        assert.equal((await bob.listMcpPresets()).user.presets.length, 0);
        assert.equal((await alice.listMcpPresets()).user.presets.length, 1);
        await assert.rejects(alice.setMcpPresets({ scope: "shared", expectedRevision: "0", presets: [entry], isAdmin: true }), { status: 403 });
        await admin.call("setMcpPresets", { scope: "shared", expectedRevision: "0", presets: [entry] });
        assert.equal((await bob.listMcpPresets()).shared.presets.length, 1);
        await assert.rejects(admin.call("setMcpPresets", { scope: "shared", expectedRevision: "0", presets: [] }), { status: 409 });
        runtime.authz.adminScope = "accounting";
        assert.equal((await admin.call("listMcpPresets")).canManageShared, false);
        await assert.rejects(admin.call("setMcpPresets", { scope: "shared", expectedRevision: "1", presets: [] }), { status: 403 });
    } finally { await new Promise(resolve => server.close(resolve)); }
});
