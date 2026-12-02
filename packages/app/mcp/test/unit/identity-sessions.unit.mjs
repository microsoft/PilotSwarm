#!/usr/bin/env node
// Unit test: identity sessions over the MCP server.
//
// Only a per-user caller (stdio + --api-url + the person's cached login) may
// create or reach an identity session. Direct mode (service store), a static
// PILOTSWARM_API_TOKEN and the shared-key HTTP transport are refused, never
// mapped to a service identity. The owner is never sent from MCP: the Web API
// takes it from the bearer. Run after `npm run build:mcp`.
import assert from "node:assert/strict";
import { registerSessionTools } from "../../dist/src/tools/sessions.js";
// Loaded lazily so that, before the guard exists, every case fails on behavior, not on a missing module.
const guardModule = await import("../../dist/src/identity-guard.js").catch(() => ({}));
const identityCallerFor = guardModule.identityCallerFor ?? (() => undefined);
const guardIdentityContact = guardModule.guardIdentityContact ?? (() => {});
import { PilotSwarmClient } from "pilotswarm-sdk";

const handlersFor = (ctx) => {
    const handlers = new Map();
    registerSessionTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) }, ctx);
    return handlers;
};
const parse = (result) => {
    assert.equal(result.isError, true, `an error answer: ${result.content?.[0]?.text}`);
    return JSON.parse(result.content[0].text);
};
const spyClient = () => {
    const calls = [];
    return {
        calls,
        createSession: async (opts) => { calls.push(opts); return { sessionId: "new-1", send: async () => {} }; },
        createSessionForAgent: async (...a) => { calls.push(a); return { sessionId: "new-a" }; },
    };
};

// M01. Who counts as a per-user caller.
{
    assert.equal(identityCallerFor({ webMode: false, transport: "stdio", credentialKind: null }), false, "direct mode");
    assert.equal(identityCallerFor({ webMode: true, transport: "stdio", credentialKind: "service" }), false, "static token");
    assert.equal(identityCallerFor({ webMode: true, transport: "stdio", credentialKind: null }), false, "auth disabled");
    assert.equal(identityCallerFor({ webMode: true, transport: "http", credentialKind: "user" }), false, "shared-key HTTP");
    assert.equal(identityCallerFor({ webMode: true, transport: "stdio", credentialKind: "user" }), true, "stdio + user login");
}

// M02. Non-owner surfaces refuse create_session identity_mode "user"; nothing is created.
for (const ctx of [
    { webMode: false, identityCaller: false },
    { webMode: true, identityCaller: false },
    { webMode: true },
]) {
    const client = spyClient();
    const create = handlersFor({ ...ctx, client, mgmt: {} }).get("create_session");
    const body = parse(await create({ model: "m", identity_mode: "user" }));
    assert.equal(body.code, "IDENTITY_SESSION_CALLER_REQUIRED");
    const named = parse(await create({ agent: "x", identity_mode: "user" }));
    assert.equal(named.code, "IDENTITY_SESSION_CALLER_REQUIRED");
    assert.equal(client.calls.length, 0);
}

// M03. The owner (stdio + user login) creates it; MCP sends no owner and no visibility.
{
    const client = spyClient();
    const create = handlersFor({ webMode: true, identityCaller: true, client, mgmt: {} }).get("create_session");
    const result = await create({ model: "m", identity_mode: "user" });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].identityMode, "user");
    assert.equal("owner" in client.calls[0], false);
    assert.equal("visibility" in client.calls[0], false);
    // Named-agent identity creation is not in this slice: refused, even for the owner.
    assert.equal(parse(await create({ agent: "x", identity_mode: "user" })).code, "IDENTITY_SESSION_DENIED");
    assert.equal(client.calls.length, 1);
}

// M04. The web client carries identityMode to the Web API (the portal binds the bearer's principal).
{
    const client = new PilotSwarmClient({ apiUrl: "http://127.0.0.1:9" });
    const sent = [];
    client._api = { call: async (op, params) => { sent.push([op, params]); return { sessionId: "s1" }; } };
    await client.createSession({ model: "m", identityMode: "user" });
    assert.deepEqual(sent[0][0], "createSession");
    assert.equal(sent[0][1].identityMode, "user");
    assert.equal("owner" in sent[0][1], false);
}

// M05. Without a per-user caller, any tool aimed at an identity session is refused before it runs.
{
    const lookups = [];
    const mgmt = {
        getSession: async (id) => {
            lookups.push(id);
            if (id === "ids") return { sessionId: id, identityMode: "user" };
            if (id === "gone") throw Object.assign(new Error("not found"), { status: 404, code: "NOT_FOUND" });
            if (id === "boom") throw new Error("connection reset");
            return { sessionId: id, identityMode: "managed" };
        },
    };
    const ran = [];
    const server = { tools: new Map(), registerTool(name, spec, handler) { this.tools.set(name, handler); } };
    guardIdentityContact(server, { identityCaller: false, mgmt });
    server.registerTool("send_message", {}, async (args) => { ran.push(args); return { content: [{ type: "text", text: "ok" }] }; });
    const send = server.tools.get("send_message");
    for (const args of [{ session_id: "ids" }, { agent_id: "ids" }, { parent_session_id: "ids" }, { session_ids: ["m1", "ids"] }, { session_id: "boom" }]) {
        assert.equal(parse(await send({ ...args, prompt: "x" })).code, "IDENTITY_SESSION_DENIED", JSON.stringify(args));
    }
    assert.equal(ran.length, 0);
    await send({ session_id: "m1", prompt: "x" });
    await send({ session_id: "gone", prompt: "x" });
    await send({ prompt: "no session" });
    assert.equal(ran.length, 3);

    // The per-user caller is not intercepted: the Web API enforces the owner.
    const ownerServer = { tools: new Map(), registerTool(name, spec, handler) { this.tools.set(name, handler); } };
    lookups.length = 0;
    guardIdentityContact(ownerServer, { identityCaller: true, mgmt });
    ownerServer.registerTool("send_message", {}, async (args) => { ran.push(args); return { content: [] }; });
    await ownerServer.tools.get("send_message")({ session_id: "ids", prompt: "x" });
    assert.equal(lookups.length, 0);
    assert.equal(ran.length, 4);
}

// M06. Without a per-user caller, resources and listings do not reach identity sessions either.
{
    const rows = [{ sessionId: "m1", identityMode: "managed" }, { sessionId: "ids", identityMode: "user" }];
    const mgmt = {
        getSession: async (id) => rows.find((r) => r.sessionId === id) ?? null,
        listSessions: async () => rows.slice(),
        listSessionsPage: async () => ({ sessions: rows.slice(), hasMore: false }),
    };
    const read = [];
    const server = {
        tools: new Map(), resources: new Map(),
        registerTool(name, spec, handler) { this.tools.set(name, handler); },
        registerResource(name, template, meta, handler) { this.resources.set(name, handler); },
    };
    guardIdentityContact(server, { identityCaller: false, mgmt });
    server.registerResource("session-detail", {}, {}, async (uri, variables) => { read.push(variables.id); return { contents: [] }; });
    const detail = server.resources.get("session-detail");
    await assert.rejects(detail(new URL("pilotswarm://sessions/ids"), { id: "ids" }), /IDENTITY_SESSION_DENIED/);
    assert.deepEqual(read, []);
    await detail(new URL("pilotswarm://sessions/m1"), { id: "m1" });
    assert.deepEqual(read, ["m1"]);
    assert.deepEqual((await mgmt.listSessions()).map((r) => r.sessionId), ["m1"], "list hides identity sessions");
    assert.deepEqual((await mgmt.listSessionsPage({})).sessions.map((r) => r.sessionId), ["m1"], "page hides identity sessions");

    // The per-user caller lists its own sessions; the Web API scopes them to the owner.
    const ownerMgmt = { listSessions: async () => rows.slice(), getSession: mgmt.getSession };
    guardIdentityContact({ registerTool() {}, registerResource() {} }, { identityCaller: true, mgmt: ownerMgmt });
    assert.equal((await ownerMgmt.listSessions()).length, 2);
}

console.log("identity-sessions.unit: MCP identity mode needs a per-user caller — OK");
