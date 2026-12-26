#!/usr/bin/env node
// Unit test — send_message refuses a canvas comment queue id ("cm:..."). The
// server owns those ids: a caller's message with one could settle or block a
// comment send. Recording mocks, no DB, no network.
//
// Usage:  node packages/app/mcp/test/unit/reserved-message-ids.unit.mjs

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../dist/src/server.js";

const results = [];
function record(name, ok, detail = "") {
    results.push({ name, ok });
    console.log(`${ok ? "✅" : "❌"} ${name.padEnd(72)} ${ok ? "PASS" : "FAIL"}${detail ? ` (${detail})` : ""}`);
}

function makeCtx(sends) {
    const session = { send: async (prompt, options) => { sends.push({ prompt, options }); } };
    return {
        client: { resumeSession: async () => session },
        mgmt: { getSession: async (sessionId) => ({ sessionId }) },
        facts: { async readFacts() { return { count: 0, facts: [] }; } },
        enhancedFacts: null,
        graph: null,
        api: null,
        admin: false,
        webMode: false,
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
    };
}

async function call(ctx, name, args) {
    const server = createMcpServer(ctx);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "reserved-ids-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
        const res = await client.callTool({ name, arguments: args });
        let body;
        try { body = JSON.parse(res.content[0].text); } catch { body = res.content?.[0]?.text; }
        return { res, body };
    } finally {
        await client.close();
    }
}

async function main() {
    const sends = [];
    const ctx = makeCtx(sends);
    const sid = "11111111-1111-4111-8111-111111111111";
    const refused = await call(ctx, "send_message", { session_id: sid, message: "hi", client_message_ids: ["cm:1:b-0000000001"] });
    record("a cm: id is refused with INVALID_REQUEST", refused.res.isError === true && /INVALID_REQUEST|cm:/.test(JSON.stringify(refused.body)), JSON.stringify(refused.body));
    record("nothing is sent", sends.length === 0);
    const ok = await call(ctx, "send_message", { session_id: sid, message: "hi", client_message_ids: ["c-1"] });
    record("an ordinary id is sent", ok.res.isError !== true && sends.length === 1 && sends[0].options.clientMessageIds[0] === "c-1", JSON.stringify(ok.body));

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
});
