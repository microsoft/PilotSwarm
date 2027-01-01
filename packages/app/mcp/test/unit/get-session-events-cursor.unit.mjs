import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../dist/src/server.js";

test("MCP get_session_events documents 0 vs omitted and forwards cursors through multi-page paging", async () => {
    const SID = randomUUID();
    const allEvents = Array.from({ length: 100 }, (_, i) => ({
        seq: i + 1,
        sessionId: SID,
        eventType: i % 2 === 0 ? "user.message" : "assistant.message",
        data: { ordinal: i + 1 },
        createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    }));

    const recorded = [];
    const ctx = {
        client: {},
        mgmt: {
            getSession: async () => ({ sessionId: SID, identityMode: "default" }),
            getSessionEvents: async (sessionId, afterSeq, limit, eventTypes) => {
                recorded.push({ sessionId, afterSeq, limit, eventTypes });
                const cap = limit ?? 50;
                if (afterSeq !== undefined && afterSeq >= 0) {
                    return allEvents.filter((e) => e.seq > afterSeq).slice(0, cap);
                }
                return allEvents.slice(-cap);
            },
            getSessionEventsBefore: async () => [],
            getSessionStatus: async () => ({}),
        },
        facts: { async readFacts() { return { count: 0, facts: [] }; } },
        enhancedFacts: null,
        graph: null,
        api: null,
        admin: true,
        webMode: false,
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
    };

    const server = createMcpServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cursor-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
        // 1. Tool description and after_seq schema explicitly document 0 vs omitted
        const { tools } = await client.listTools();
        const tool = tools.find((t) => t.name === "get_session_events");
        assert.ok(tool, "get_session_events tool must be registered");
        const afterSeqDesc = tool.inputSchema?.properties?.after_seq?.description || "";
        assert.match(afterSeqDesc, /\b0\b/, "after_seq description must mention 0");
        assert.match(afterSeqDesc, /latest|omit/i, "after_seq description must document omitted -> latest page");
        assert.match(afterSeqDesc, /oldest|first/i, "after_seq description must document 0 -> oldest/first page");

        // 2. Omitted after_seq forwards undefined and returns latest page
        const latestRes = await client.callTool({
            name: "get_session_events",
            arguments: { session_id: SID, limit: 40 },
        });
        const latestPayload = JSON.parse(latestRes.content[0].text);
        assert.equal(recorded[0].afterSeq, undefined, "omitted after_seq must reach mgmt as undefined");
        assert.equal(latestPayload.count, 40);
        assert.equal(latestPayload.events[0].seq, 61);
        assert.equal(latestPayload.events[39].seq, 100);

        // 3. Forward paging starting from after_seq: 0 reads all 100 events in pages of 40
        const seen = [];
        let cursor = 0;
        for (;;) {
            const res = await client.callTool({
                name: "get_session_events",
                arguments: { session_id: SID, after_seq: cursor, limit: 40 },
            });
            const payload = JSON.parse(res.content[0].text);
            if (payload.count === 0) break;
            seen.push(...payload.events.map((e) => e.seq));
            cursor = payload.latest_seq;
        }
        assert.equal(recorded[1].afterSeq, 0, "after_seq: 0 must reach mgmt as 0");
        assert.deepEqual(seen, Array.from({ length: 100 }, (_, i) => i + 1));
    } finally {
        await client.close();
    }
});
