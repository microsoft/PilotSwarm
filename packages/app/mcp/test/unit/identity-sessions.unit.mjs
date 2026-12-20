import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer } from "../../dist/src/server.js";

const IDS = "11111111-1111-4111-8111-111111111111";      // identity session (alice)
const IDS_OWNER = "15151515-1515-4515-8515-151515151515"; // identity session, used only by its owner
const MANAGED = "22222222-2222-4222-8222-222222222222";  // ordinary session
const MISSING = "33333333-3333-4333-8333-333333333333";  // no such session
const BOOM = "44444444-4444-4444-8444-444444444444";     // its lookup fails
const SESSION_ARG = /(^|_)session_ids?$|^workflow_id$|^run_again_of$|^agent_ids?$|^agent_or_session_id$/;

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
        [MANAGED]: { sessionId: MANAGED, identityMode: "default", title: "shared work", status: "idle" },
    };
    const getSession = async (id) => {
        lookups.push(id);
        if (id === "ambiguous") return { sessionId: id };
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

const sessionArgsOf = (spec) => {
    const shape = spec?.inputSchema?.shape ?? spec?.inputSchema ?? {};
    return Object.keys(shape).filter((key) => SESSION_ARG.test(key));
};
const argFor = (key, id) => ({ [key]: /_ids$/.test(key) ? [id] : id });

for (const [label, opts] of [
    ["direct stdio", { transport: "stdio", webMode: false }],
    ["static bearer stdio", { transport: "stdio" }],
    ["personal stdio", { transport: "stdio", identityCaller: true }],
    ["shared HTTP", { transport: "http" }],
]) {
    test(`${label}: the registered surface refuses identity contact before effects`, async () => {
        const { ctx, calls } = fakeContext(opts);
        Object.assign(ctx, opts);
        const { tools, resources } = captureServer(ctx);
        const extra = opts.transport === "stdio" ? {} : { requestInfo: { headers: { authorization: "Bearer test" } } };
        const call = (name, args) => tools.get(name).handler(args, extra);
        const denial = await call("send_message", { identity_only: true });
        assert.equal(denial.isError, true);
        assert.equal(JSON.parse(denial.content[0].text).code, "IDENTITY_SESSION_DENIED");
        for (const [name, { spec }] of tools) {
            for (const key of sessionArgsOf(spec)) {
                assert.deepEqual(await call(name, argFor(key, IDS)), denial, `${name}.${key}`);
            }
        }
        for (const id of [IDS, MISSING, BOOM, "ambiguous"]) {
            for (const [name, args] of [
                ["read_facts", { reader_session_id: id }],
                ["read_facts", { granted_session_ids: [MANAGED, id] }],
                ["send_message", { session_id: id, message: "hello" }],
                ["workflow_definition", { operation: "start", rerun_from: { workflow_id: id } }],
            ]) assert.deepEqual(await call(name, args), denial, name);
            const read = resources.get("session-detail");
            await assert.rejects(read.handler(new URL(`pilotswarm://sessions/${id}`), { id }, extra), { code: "IDENTITY_SESSION_DENIED" });
        }
        assert.deepEqual(calls, [], "classification only; no downstream operation");
        const listed = (await call("list_sessions", {})).content[0].text;
        assert.ok(listed.includes(MANAGED) && !listed.includes(IDS) && !listed.includes(IDS_OWNER));
        assert.notEqual((await call("create_session", { model: "m" })).isError, true); // START-ID: identity_mode is retired; omission is the default
        assert.equal(calls.filter(([_, op]) => op === "createSession").length, 1);
        assert.notEqual((await call("send_message", { session_id: MANAGED, message: "hello" })).isError, true);
        assert.equal(calls.filter(([_, op, args]) => op === "send" && args[0] === MANAGED && args[1] === "hello").length, 1);
        assert.notEqual((await call("read_facts", { reader_session_id: MANAGED, granted_session_ids: [MANAGED] })).isError, true);
        assert.deepEqual(calls.filter(([_, op]) => op === "readFacts"), [["facts", "readFacts", [{}, { readerSessionId: MANAGED, grantedSessionIds: [MANAGED] }]]]);
    });
}
