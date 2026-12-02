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
import * as sdk from "pilotswarm-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer } from "../../dist/src/server.js";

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
    // SEC-8: a missing session ("gone") gets the very same answer as an identity session (no existence oracle).
    const answers = [];
    for (const args of [{ session_id: "ids" }, { agent_id: "ids" }, { parent_session_id: "ids" }, { session_ids: ["m1", "ids"] }, { session_id: "boom" }, { session_id: "gone" }]) {
        const result = await send({ ...args, prompt: "x" });
        assert.equal(parse(result).code, "IDENTITY_SESSION_DENIED", JSON.stringify(args));
        answers.push(JSON.stringify(result));
    }
    for (const a of answers) assert.equal(a, answers[0], "byte-identical refusals");
    assert.equal(answers[0].includes("ids"), false, "no session id in the refusal");
    assert.equal(ran.length, 0);
    await send({ session_id: "m1", prompt: "x" });
    await send({ prompt: "no session" });
    assert.equal(ran.length, 2);

    // The per-user caller is not intercepted: the Web API enforces the owner.
    const ownerServer = { tools: new Map(), registerTool(name, spec, handler) { this.tools.set(name, handler); } };
    lookups.length = 0;
    guardIdentityContact(ownerServer, { identityCaller: true, mgmt });
    ownerServer.registerTool("send_message", {}, async (args) => { ran.push(args); return { content: [] }; });
    await ownerServer.tools.get("send_message")({ session_id: "ids", prompt: "x" });
    assert.equal(lookups.length, 0);
    assert.equal(ran.length, 3);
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

// ── WO-DEV-7: identity sessions over the hosted HTTP MCP transport ─────────
//
// HTTP MCP is a supported surface for identity sessions, but in S1 user auth
// does not exist: every identity-session operation over HTTP reaches the
// user-auth step (pilotswarm-sdk authenticateIdentityUser) and fails with one
// stable answer. It never runs under the shared key or a service identity, and
// the answer is the same for an identity session, a missing session and a
// session whose identity cannot be read (no existence leak).
//
// Cases M07..M11 each run on their own so one failure does not hide the others.
const USER_AUTH = "USER_AUTH_NOT_IMPLEMENTED";
const USER_AUTH_MESSAGE = "USER_AUTH_NOT_IMPLEMENTED: user auth not yet implemented";
const IDS = "11111111-1111-4111-8111-111111111111";      // identity session (alice)
const IDS_OWNER = "15151515-1515-4515-8515-151515151515"; // identity session, used only by its owner (M11)
const MANAGED = "22222222-2222-4222-8222-222222222222";  // ordinary session
const MISSING = "33333333-3333-4333-8333-333333333333";  // no such session
const BOOM = "44444444-4444-4444-8444-444444444444";     // its lookup fails
const SHARED_KEY_HEADER = "Bearer shared-mcp-key";
// What the MCP SDK hands a tool or resource handler as its last argument on the HTTP transport.
const httpExtra = (authorization = SHARED_KEY_HEADER) => ({
    signal: new AbortController().signal,
    requestId: 1,
    requestInfo: { headers: authorization === null ? {} : { authorization } },
});
const SESSION_ARG = /(^|_)session_ids?$|^workflow_id$|^run_again_of$/;

const failures = [];
async function caseOf(id, run) {
    try {
        await run();
        console.log(`✅ ${id}`);
    } catch (err) {
        failures.push(id);
        console.log(`❌ ${id}: ${err?.stack ?? err}`);
    }
}

/**
 * A full server context on fakes. Every method on client/mgmt/facts/graph/api/web
 * is recorded in `calls` (except mgmt.getSession, recorded in `lookups`), so a
 * case can prove nothing ran under the shared key.
 */
function fakeContext({ transport = "http", identityCaller = false, notFound = "throw" } = {}) {
    const calls = [];
    const lookups = [];
    const recorder = (label, own = {}) => new Proxy(own, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
            return (...args) => { calls.push([label, String(prop), args]); return Promise.resolve({}); };
        },
    });
    const views = {
        [IDS]: { sessionId: IDS, identityMode: "user", title: "alice private", status: "idle" },
        [IDS_OWNER]: { sessionId: IDS_OWNER, identityMode: "user", title: "own", status: "idle" },
        [MANAGED]: { sessionId: MANAGED, identityMode: "managed", title: "shared work", status: "idle" },
    };
    const getSession = async (id) => {
        lookups.push(id);
        if (id === BOOM) throw new Error("connection reset");
        const view = views[id];
        if (!view) {
            if (notFound === "null") return null;
            throw Object.assign(new Error(`session ${id} not found`), { status: 404, code: "NOT_FOUND" });
        }
        return { ...view };
    };
    const handle = (sessionId) => ({
        sessionId,
        send: async (...a) => { calls.push(["session", "send", [sessionId, ...a]]); },
        sendAndWait: async (...a) => { calls.push(["session", "sendAndWait", [sessionId, ...a]]); return "ok"; },
    });
    const client = recorder("client", {
        createSession: async (opts) => { calls.push(["client", "createSession", [opts]]); return handle("new-1"); },
        createSessionForAgent: async (...a) => { calls.push(["client", "createSessionForAgent", a]); return handle("new-a"); },
        resumeSession: async (id) => { calls.push(["client", "resumeSession", [id]]); return handle(id); },
    });
    const mgmt = recorder("mgmt", {
        getSession,
        listSessions: async () => Object.values(views).map((v) => ({ ...v })),
        listSessionsPage: async () => ({ sessions: Object.values(views).map((v) => ({ ...v })), hasMore: false }),
    });
    const ctx = {
        client,
        mgmt,
        facts: recorder("facts"),
        enhancedFacts: recorder("enhancedFacts", { capabilities: { search: true, embedder: true } }),
        graph: recorder("graph"),
        api: recorder("api"),
        web: recorder("web", { ops: recorder("web.ops") }),
        admin: true,
        agentMgmt: "full",
        workflowCommands: true,
        workflowTestMode: false,
        role: "admin",
        authz: { ownershipEnforced: true, defaultVisibility: "private", systemVisibility: "read" },
        webMode: true,
        transport,
        identityCaller,
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
    };
    return { ctx, calls, lookups };
}

/** Builds the real MCP server on a context and captures every tool and resource as registered (guard applied). */
function captureServer(ctx) {
    const tools = new Map();
    const resources = new Map();
    const proto = McpServer.prototype;
    const registerTool = proto.registerTool;
    const registerResource = proto.registerResource;
    proto.registerTool = function (name, spec, handler) {
        tools.set(name, { spec, handler });
        return registerTool.call(this, name, spec, handler);
    };
    proto.registerResource = function (name, template, meta, handler) {
        resources.set(name, { template: typeof template === "string" ? template : String(template?.uriTemplate), handler });
        return registerResource.call(this, name, template, meta, handler);
    };
    try {
        createMcpServer(ctx);
    } finally {
        proto.registerTool = registerTool;
        proto.registerResource = registerResource;
    }
    return { tools, resources };
}

const sessionArgsOf = (spec) => {
    const shape = spec?.inputSchema?.shape ?? spec?.inputSchema ?? {};
    return Object.keys(shape).filter((key) => SESSION_ARG.test(key));
};
const argFor = (key, id) => ({ [key]: /_ids$/.test(key) ? [id] : id });

function assertUserAuthRefusal(result, label) {
    assert.equal(result?.isError, true, `${label}: an error answer (${result?.content?.[0]?.text})`);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.code, USER_AUTH, `${label}: code`);
    assert.equal(body.error, USER_AUTH_MESSAGE, `${label}: message`);
    assert.equal("session_id" in body, false, `${label}: no session id in the answer`);
}
const assertUserAuthError = (err, label) => {
    assert.equal(err?.message, USER_AUTH_MESSAGE, `${label}: message`);
    assert.equal(err?.code, USER_AUTH, `${label}: code`);
    return true;
};

// M07. Every identity operation over HTTP MCP reaches the user-auth step and fails USER_AUTH_NOT_IMPLEMENTED;
// nothing runs under the shared key.
await caseOf("M07 identity operations over HTTP MCP fail USER_AUTH_NOT_IMPLEMENTED", async () => {
    const { ctx, calls, lookups } = fakeContext();
    const { tools, resources } = captureServer(ctx);
    const enumerated = [];
    for (const [name, { spec, handler }] of tools) {
        for (const key of sessionArgsOf(spec)) {
            enumerated.push(`${name}.${key}`);
            calls.length = 0;
            lookups.length = 0;
            const result = await handler(argFor(key, IDS), httpExtra());
            assertUserAuthRefusal(result, `${name}.${key}`);
            assert.deepEqual(calls, [], `${name}.${key}: nothing reached client/mgmt/facts/api under the shared key`);
            assert.ok(lookups.length <= 1, `${name}.${key}: only the guard's own identity lookup (${lookups.length})`);
        }
    }
    // The tools that must be in the enumeration (a regression that drops one from the schema walk fails here).
    for (const required of [
        "send_message.session_id", "send_and_wait.session_id", "get_session_detail.session_id", "get_session_events.session_id",
        "abort_session.session_id", "delete_session.session_id", "rename_session.session_id",
        "store_fact.session_id", "read_facts.session_id", "read_facts.reader_session_id", "read_facts.granted_session_ids",
        "delete_fact.session_id", "list_artifacts.session_id", "get_agent_tree.session_id",
        "update_workflow.session_id", "send_workflow_input.workflow_id", "workflow_definition.owner_session_id",
    ]) {
        assert.ok(enumerated.includes(required), `M07 enumerates ${required} (got ${enumerated.join(", ")})`);
    }

    // A session named only inside a nested argument: workflow_definition start rerun_from.workflow_id.
    calls.length = 0;
    const rerun = await tools.get("workflow_definition").handler({ operation: "start", owner_session_id: MANAGED, rerun_from: { workflow_id: IDS } }, httpExtra());
    assertUserAuthRefusal(rerun, "workflow_definition.rerun_from.workflow_id");
    assert.deepEqual(calls, []);

    // Resources that name a session as {id}.
    const sessionResources = [...resources].filter(([, r]) => r.template.includes("{id}"));
    assert.ok(sessionResources.length >= 4, `session resources: ${sessionResources.map(([n]) => n).join(", ")}`);
    for (const [name, { template, handler }] of sessionResources) {
        calls.length = 0;
        const uri = new URL(template.replace("{id}", IDS));
        await assert.rejects(handler(uri, { id: IDS }, httpExtra()), (err) => assertUserAuthError(err, name));
        assert.deepEqual(calls, [], `${name}: nothing read under the shared key`);
    }

    // Creating an identity session over HTTP: the user-auth step, before any create reaches the client or mgmt.
    calls.length = 0;
    for (const args of [{ model: "m", identity_mode: "user" }, { agent: "x", identity_mode: "user" }, { model: "m", identity_mode: "user", prompt: "hi" }]) {
        assertUserAuthRefusal(await tools.get("create_session").handler(args, httpExtra()), `create_session ${JSON.stringify(args)}`);
    }
    assert.deepEqual(calls, [], "no create call reached client or mgmt");

    // Listings over HTTP leave identity sessions out.
    const listed = await tools.get("list_sessions").handler({}, httpExtra());
    assert.equal(listed.content[0].text.includes(IDS), false, "list_sessions hides identity sessions");
    assert.equal(listed.content[0].text.includes("alice private"), false, "list_sessions hides identity titles");
    assert.equal(listed.content[0].text.includes(MANAGED), true, "list_sessions still lists managed sessions");
});

// M08. Non-identity operations still work under the shared key.
await caseOf("M08 non-identity operations over HTTP MCP still run under the shared key", async () => {
    const { ctx, calls, lookups } = fakeContext();
    const { tools, resources } = captureServer(ctx);
    const detail = await tools.get("get_session_detail").handler({ session_id: MANAGED }, httpExtra());
    assert.notEqual(detail.isError, true, detail.content?.[0]?.text);
    assert.equal(JSON.parse(detail.content[0].text).session.sessionId, MANAGED);
    assert.ok(lookups.filter((id) => id === MANAGED).length >= 2, "the guard and the tool both read the session");

    calls.length = 0;
    const sent = await tools.get("send_message").handler({ session_id: MANAGED, message: "hello" }, httpExtra());
    assert.notEqual(sent.isError, true, sent.content?.[0]?.text);
    assert.ok(calls.some(([label, method, args]) => label === "session" && method === "send" && args[0] === MANAGED && args[1] === "hello"), JSON.stringify(calls));

    // A managed create keeps working; tools that name no session are untouched.
    calls.length = 0;
    const created = await tools.get("create_session").handler({ model: "m" }, httpExtra());
    assert.notEqual(created.isError, true, created.content?.[0]?.text);
    assert.equal(calls.filter(([l, m]) => l === "client" && m === "createSession").length, 1);
    assert.equal(calls.find(([l, m]) => l === "client" && m === "createSession")[2][0].identityMode, undefined);

    const read = resources.get("session-detail");
    const out = await read.handler(new URL(`pilotswarm://sessions/${MANAGED}`), { id: MANAGED }, httpExtra());
    assert.ok(Array.isArray(out?.contents), "session-detail resource reads a managed session");
});

// M09. No service-identity fallback: the hook refuses whatever the request carries, and nothing for an
// identity session reaches mgmt with an owner or principal.
await caseOf("M09 no shared-key or service-identity fallback", async () => {
    const { authenticateIdentityUser, USER_AUTH_NOT_IMPLEMENTED } = sdk;
    assert.equal(typeof authenticateIdentityUser, "function", "pilotswarm-sdk exports authenticateIdentityUser");
    assert.equal(USER_AUTH_NOT_IMPLEMENTED, USER_AUTH);
    for (const authorization of [undefined, null, SHARED_KEY_HEADER, "Bearer eyJ.user.token"]) {
        const result = await authenticateIdentityUser({ surface: "http-mcp", authorization, sessionId: IDS, operation: "send_message" });
        assert.equal(result.ok, false, `ok:false with authorization ${String(authorization)}`);
        assert.equal(result.code, USER_AUTH);
        assert.equal(result.message, USER_AUTH_MESSAGE);
    }

    const { ctx, calls } = fakeContext();
    const { tools } = captureServer(ctx);
    calls.length = 0;
    for (const authorization of [SHARED_KEY_HEADER, "Bearer eyJ.user.token", null]) {
        assertUserAuthRefusal(await tools.get("send_message").handler({ session_id: IDS, message: "x" }, httpExtra(authorization)), `send_message ${authorization}`);
        assertUserAuthRefusal(await tools.get("create_session").handler({ model: "m", identity_mode: "user" }, httpExtra(authorization)), `create ${authorization}`);
        assertUserAuthRefusal(await tools.get("read_facts").handler({ reader_session_id: IDS }, httpExtra(authorization)), `read_facts ${authorization}`);
    }
    // Also when the caller passes no MCP extra at all.
    assertUserAuthRefusal(await tools.get("send_message").handler({ session_id: IDS, message: "x" }), "send_message without extra");
    assert.equal(calls.some(([, method]) => /createSession/.test(method)), false, "identity create never reaches createSession");
    assert.equal(calls.some(([, , args]) => /"(owner|principal|identityMode)"/.test(JSON.stringify(args ?? []))), false, "no call carries an owner or principal");
    assert.deepEqual(calls, [], "nothing ran under the shared key");
});

// M10. No existence leak: an identity session, a missing one and one whose lookup fails answer byte-identically.
await caseOf("M10 identity vs missing vs lookup error are indistinguishable over HTTP MCP", async () => {
    for (const notFound of ["throw", "null"]) {
        const { ctx, calls } = fakeContext({ notFound });
        const { tools, resources } = captureServer(ctx);
        calls.length = 0;
        const answers = [];
        for (const id of [IDS, MISSING, BOOM]) {
            answers.push(JSON.stringify(await tools.get("send_message").handler({ session_id: id, message: "x" }, httpExtra())));
            answers.push(JSON.stringify(await tools.get("get_session_detail").handler({ session_id: id }, httpExtra())));
            answers.push(JSON.stringify(await tools.get("read_facts").handler({ session_id: id }, httpExtra())));
        }
        for (const a of answers) assert.equal(a, answers[0], `${notFound}: byte-identical tool answers`);
        assertUserAuthRefusal(JSON.parse(answers[0]), `${notFound}: the shared answer`);

        const errors = [];
        for (const id of [IDS, MISSING, BOOM]) {
            try {
                await resources.get("session-detail").handler(new URL(`pilotswarm://sessions/${id}`), { id }, httpExtra());
                errors.push("resolved");
            } catch (err) {
                errors.push(JSON.stringify({ message: err.message, code: err.code }));
            }
        }
        assert.deepEqual(errors, [errors[0], errors[0], errors[0]], `${notFound}: identical resource errors`);
        assert.equal(errors[0], JSON.stringify({ message: USER_AUTH_MESSAGE, code: USER_AUTH }));
        assert.deepEqual(calls, [], `${notFound}: nothing ran under the shared key`);
    }

    // The guard on its own (as the HTTP server installs it) gives the same answer.
    const lookupFor = (id) => {
        if (id === IDS) return { sessionId: id, identityMode: "user" };
        if (id === BOOM) throw new Error("connection reset");
        throw Object.assign(new Error("not found"), { status: 404 });
    };
    const ran = [];
    const server = { tools: new Map(), registerTool(name, spec, handler) { this.tools.set(name, handler); } };
    guardIdentityContact(server, { identityCaller: false, transport: "http", mgmt: { getSession: async (id) => lookupFor(id) } });
    server.registerTool("send_message", {}, async (args) => { ran.push(args); return { content: [] }; });
    const out = [];
    for (const id of [IDS, MISSING, BOOM]) out.push(JSON.stringify(await server.tools.get("send_message")({ session_id: id }, httpExtra())));
    assert.deepEqual(out, [out[0], out[0], out[0]]);
    assert.deepEqual(ran, []);
});

// M11. stdio + the person's own login is unchanged: the Web API takes the owner from the bearer.
await caseOf("M11 stdio + user caller still reaches its identity sessions", async () => {
    const { ctx, calls, lookups } = fakeContext({ transport: "stdio", identityCaller: true });
    const { tools, resources } = captureServer(ctx);
    const sent = await tools.get("send_message").handler({ session_id: IDS_OWNER, message: "mine" }, {});
    assert.notEqual(sent.isError, true, sent.content?.[0]?.text);
    assert.ok(calls.some(([label, method, args]) => label === "session" && method === "send" && args[0] === IDS_OWNER), JSON.stringify(calls));

    const detail = await tools.get("get_session_detail").handler({ session_id: IDS_OWNER }, {});
    assert.notEqual(detail.isError, true, detail.content?.[0]?.text);

    calls.length = 0;
    const created = await tools.get("create_session").handler({ model: "m", identity_mode: "user" }, {});
    assert.notEqual(created.isError, true, created.content?.[0]?.text);
    const create = calls.find(([l, m]) => l === "client" && m === "createSession");
    assert.equal(create?.[2]?.[0]?.identityMode, "user");
    assert.equal("owner" in create[2][0], false);

    const out = await resources.get("session-detail").handler(new URL(`pilotswarm://sessions/${IDS_OWNER}`), { id: IDS_OWNER }, {});
    assert.ok(Array.isArray(out?.contents));
    // The owner path is not intercepted: no guard lookup before the tool's own.
    assert.ok(lookups.length >= 1);
});

// ── SEC-8: session discovery ────────────────────────────────────────────────

// M12. Direct stdio (no person): a hidden identity session answers byte-identically to a missing id.
await caseOf("M12 direct stdio: identity session vs missing vs lookup error are byte-identical", async () => {
    const { SESSION_UNREACHABLE_MESSAGE } = guardModule;
    for (const notFound of ["throw", "null"]) {
        const { ctx, calls } = fakeContext({ transport: "stdio", notFound });
        ctx.webMode = false; // legacy direct mode: the service store, no Web API
        const { tools, resources } = captureServer(ctx);
        calls.length = 0;
        const perId = [];
        for (const id of [IDS, MISSING, BOOM]) {
            const answers = [];
            answers.push(JSON.stringify(await tools.get("send_message").handler({ session_id: id, message: "x" }, {})));
            answers.push(JSON.stringify(await tools.get("get_session_detail").handler({ session_id: id }, {})));
            answers.push(JSON.stringify(await tools.get("read_facts").handler({ session_id: id }, {})));
            perId.push(answers);
        }
        for (let i = 0; i < perId[0].length; i++) {
            assert.equal(perId[1][i], perId[0][i], `${notFound}: tool ${i}: identity session and missing id answer byte-identically`);
            assert.equal(perId[2][i], perId[0][i], `${notFound}: tool ${i}: lookup error answers byte-identically`);
        }
        const shared = JSON.parse(perId[0][0]);
        assert.equal(shared.isError, true);
        const body = JSON.parse(shared.content[0].text);
        assert.equal(body.code, "IDENTITY_SESSION_DENIED");
        assert.equal(typeof SESSION_UNREACHABLE_MESSAGE, "string");
        assert.equal(body.error, SESSION_UNREACHABLE_MESSAGE);
        assert.equal("session_id" in body, false, "no session id in the answer");
        for (const id of [IDS, MISSING, BOOM]) assert.equal(perId[0][0].includes(id), false, `${notFound}: the answer names no session`);
        assert.deepEqual(calls, [], `${notFound}: no tool ran`);

        const errors = [];
        for (const id of [IDS, MISSING, BOOM]) {
            try {
                await resources.get("session-detail").handler(new URL(`pilotswarm://sessions/${id}`), { id }, {});
                errors.push("resolved");
            } catch (err) {
                errors.push(JSON.stringify({ message: err.message, code: err.code }));
            }
        }
        assert.deepEqual(errors, [errors[0], errors[0], errors[0]], `${notFound}: identical resource errors`);
        assert.equal(errors[0], JSON.stringify({ message: SESSION_UNREACHABLE_MESSAGE, code: "IDENTITY_SESSION_DENIED" }));
    }
});

// A keyset-paged source (updated_at DESC, session_id DESC) whose cursor is its last raw row,
// as the management client / Web API page: identity rows are interleaved, some pages end on one.
function keysetSource() {
    const rows = [];
    let t = 1_700_000_100_000;
    const plan = ["m", "u", "m", "u", "u", "u", "m", "m", "u", "m", "u", "u"];
    plan.forEach((kind, i) => {
        const id = `${kind === "u" ? "hidden" : "visible"}-${String(i).padStart(2, "0")}`;
        rows.push({ sessionId: id, updatedAt: (t -= 1000), identityMode: kind === "u" ? "user" : "managed", title: id });
    });
    const after = (c) => (r) => r.updatedAt < c.updatedAt || (r.updatedAt === c.updatedAt && r.sessionId < c.sessionId);
    const listSessionsPage = async (opts = {}) => {
        const limit = opts.limit ?? 50;
        const pool = opts.cursor ? rows.filter(after(opts.cursor)) : rows;
        const page = pool.slice(0, limit);
        const last = page[page.length - 1];
        const hasMore = pool.length > limit;
        return { sessions: page.map((r) => ({ ...r })), hasMore, ...(hasMore && last ? { nextCursor: { updatedAt: last.updatedAt, sessionId: last.sessionId } } : {}) };
    };
    return { rows, listSessionsPage };
}

// M13. Listing pages: the next cursor never carries a hidden identity row; paging still reaches every visible row.
await caseOf("M13 listing cursor never carries a hidden identity session", async () => {
    for (const transport of ["stdio", "http"]) {
        for (const limit of [1, 2, 3]) {
            const source = keysetSource();
            const hidden = source.rows.filter((r) => r.identityMode === "user");
            const visible = source.rows.filter((r) => r.identityMode !== "user").map((r) => r.sessionId);
            const mgmt = { getSession: async () => null, listSessionsPage: source.listSessionsPage };
            guardIdentityContact({ registerTool() {}, registerResource() {} }, { identityCaller: false, transport, mgmt });
            const seen = [];
            let cursor;
            for (let n = 0; n < 50; n++) {
                const page = await mgmt.listSessionsPage({ limit, ...(cursor ? { cursor } : {}) });
                for (const row of page.sessions) {
                    assert.notEqual(row.identityMode, "user", `${transport}/${limit}: identity row listed`);
                    seen.push(row.sessionId);
                }
                assert.ok(page.sessions.length <= limit, `${transport}/${limit}: page within limit`);
                const text = JSON.stringify(page.nextCursor ?? null);
                for (const h of hidden) {
                    assert.equal(text.includes(h.sessionId), false, `${transport}/${limit}: cursor carries hidden id ${h.sessionId}`);
                    assert.equal(text.includes(String(h.updatedAt)), false, `${transport}/${limit}: cursor carries a hidden row's updatedAt`);
                }
                if (!page.hasMore) break;
                const last = page.sessions[page.sessions.length - 1];
                assert.ok(last, `${transport}/${limit}: hasMore with an empty page`);
                assert.deepEqual(page.nextCursor, { updatedAt: last.updatedAt, sessionId: last.sessionId }, `${transport}/${limit}: cursor is the last row shown`);
                cursor = page.nextCursor;
            }
            assert.deepEqual(seen, visible, `${transport}/${limit}: every visible row exactly once, in order`);
        }
    }
    // A page whose raw rows are all hidden still moves on (no empty page with hasMore, no hidden cursor).
    const source = keysetSource();
    const mgmt = { getSession: async () => null, listSessionsPage: source.listSessionsPage };
    guardIdentityContact({ registerTool() {}, registerResource() {} }, { identityCaller: false, mgmt });
    const page = await mgmt.listSessionsPage({ limit: 2, cursor: { updatedAt: source.rows[2].updatedAt, sessionId: source.rows[2].sessionId } });
    assert.deepEqual(page.sessions.map((r) => r.sessionId), ["visible-06", "visible-07"]);
    assert.deepEqual(page.nextCursor, { updatedAt: source.rows[7].updatedAt, sessionId: "visible-07" });
});

if (failures.length) {
    console.log(`identity-sessions.unit: ${failures.length} failing case(s): ${failures.join(", ")}`);
    process.exit(1);
}
console.log("identity-sessions.unit: MCP identity mode needs a per-user caller — OK");
