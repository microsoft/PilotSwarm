import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer } from "../../dist/src/server.js";

const MANAGED = "22222222-2222-4222-8222-222222222222";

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
        [MANAGED]: { sessionId: MANAGED, identityMode: "default", title: "shared work", status: "idle" },
    };
    const getSession = async (id) => {
        lookups.push(id);
        if (id === "ambiguous") return { sessionId: id };
        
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
        facts: recorder("facts", { readFacts: async (...a) => { calls.push(["facts", "readFacts", a]); return { count: 0, facts: [] }; } }),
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


// DEFAULT-ID (plan revision 6), MCP: the identity mode is default | user. The old "managed" is refused before any
// compatibility default, admission or provider lookup: no create, queue or dispatch. An omitted mode still means default.
for (const transport of ["stdio", "http"]) {
    test(`DIDM-01 ${transport}: create_session refuses identity_mode managed with no downstream call`, async () => {
        const { ctx, calls } = fakeContext({ transport });
        const { tools } = captureServer(ctx);
        const extra = transport === "stdio" ? {} : { requestInfo: { headers: { authorization: "Bearer test" } } };
        const call = (name, args) => tools.get(name).handler(args, extra);
        const refused = await call("create_session", { model: "m", identity_mode: "managed" });
        assert.equal(refused.isError, true, "managed is refused");
        assert.equal(JSON.parse(refused.content[0].text).code, "IDENTITY_SELECTOR_INVALID");
        assert.deepEqual(calls, [], "nothing created, queued or dispatched");
        // START-ID: identity_mode is retired, so every value (default and user too) is refused by presence; the schema
        // keeps the key only to read it raw. Omission still means the default.
        for (const value of ["default", "user"]) {
            const retired = await call("create_session", { model: "m", identity_mode: value });
            assert.equal(JSON.parse(retired.content[0].text).code, "IDENTITY_SELECTOR_INVALID", value);
        }
        assert.deepEqual(calls, [], "nothing created, queued or dispatched");
        for (const args of [{ model: "m" }]) {
            calls.length = 0;
            const created = await call("create_session", args);
            assert.notEqual(created.isError, true, JSON.stringify(args));
            const [opts] = calls.find(([, name]) => name === "createSession")?.[2] ?? [];
            assert.ok(opts, "created");
            assert.notEqual(opts.identityMode, "managed");
            assert.notEqual(opts.identityMode, "user");
        }
    });
}
