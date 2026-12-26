#!/usr/bin/env node
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../dist/src/server.js";

function makeCtx(admin) {
    const calls = [];
    const mgmt = {
        async listSessions() { return []; },
        async getSession(id) { return { sessionId: id, identityMode: "default", state: "idle" }; },
        async getDefaultModel() { return "mock:model"; },
        async raiseSignal(sessionId, name, opts) {
            calls.push({ op: "raiseSignal", sessionId, name, opts });
            return { sessionId, name, signalId: opts?.signalId ?? "s-1", wake: Boolean(opts?.wake), raisedAt: "2026-12-15T00:00:00.000Z", accepted: true };
        },
        async getSessionSignalState(sessionId) {
            calls.push({ op: "getSessionSignalState", sessionId });
            return { version: 1, pendingWait: null, interrupted: false, bufferedCount: 0, bufferLimit: 32, buffered: [], lastRaceOutcome: null };
        },
        async createSignalEndpoint(sessionId, signalName, opts) {
            calls.push({ op: "createSignalEndpoint", sessionId, signalName, opts });
            return { endpointId: "sgep_1", sessionId, signalName, url: "/hooks/s/pswh_x", token: "pswh_x" };
        },
        async listWebhookConnectors(opts) {
            calls.push({ op: "listWebhookConnectors", opts });
            return [];
        },
        async recordUserRole() {
            throw new Error("MCP webhook tools must NEVER mutate user roles in the DB");
        },
    };
    return {
        calls,
        ctx: {
            client: {},
            mgmt,
            facts: { async readFacts() { return { count: 0, facts: [] }; } },
            enhancedFacts: null,
            graph: null,
            api: null,
            web: null,
            admin,
            webMode: false,
            models: null,
            skills: [],
            registeredAgents: [],
            systemAgentIds: new Set(),
            async refreshSystemAgentIds() {},
        },
    };
}

async function run() {
    for (const admin of [false, true]) {
        const { ctx, calls } = makeCtx(admin);
        const server = createMcpServer(ctx);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "webhooks-mcp-test", version: "1.0.0" }, { capabilities: {} });
        await Promise.all([server.connect(st), client.connect(ct)]);
        try {
            const names = new Set((await client.listTools()).tools.map((t) => t.name));
            for (const baseTool of ["raise_signal", "get_session_signals", "create_signal_endpoint", "list_webhook_connectors", "manage_webhook_binding", "list_webhook_receipts", "replay_webhook_receipt"]) {
                assert.equal(names.has(baseTool), true, `expected ${baseTool} (admin=${admin})`);
            }
            for (const adminTool of ["get_webhook_metrics", "manage_webhook_connector", "manage_webhook_template", "update_webhook_retention_policy"]) {
                assert.equal(names.has(adminTool), admin, `${adminTool} presence must equal admin=${admin}`);
            }

            await client.callTool({ name: "raise_signal", arguments: { session_id: "11111111-1111-4111-8111-111111111111", name: "deploy_ok", data: { ok: true }, wake: true } });
            await client.callTool({ name: "get_session_signals", arguments: { session_id: "11111111-1111-4111-8111-111111111111" } });
            await client.callTool({ name: "list_webhook_connectors", arguments: {} });
            assert.equal(calls.length, 3);
            assert.equal(calls[2].opts.viewer.isAdmin, admin);
        } finally {
            await client.close();
        }
    }
    console.log("✅ webhooks-mcp.unit.mjs PASS");
}

run().catch((err) => {
    console.error("❌ webhooks-mcp.unit.mjs FAIL", err);
    process.exit(1);
});
