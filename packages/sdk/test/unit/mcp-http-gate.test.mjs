/**
 * IDENT-MANIFEST step 4 (bite B5): the session-bound HTTP gate in front of every HTTP MCP server.
 *
 * The real gate, the real registry and evaluator, and a real local upstream HTTP server. The fakes are the external
 * edges only: the caller lookup, the owner's user send and a custom identity provider (each counted).
 * - T4.4 methods of one server may differ in runAs: an exact default method gets the deployment's configured header for
 *   every admitted caller; an inherit method gets the caller's own route; a custom executor gets a token from its own
 *   registered provider. A transport that cannot honor Y refuses with TOOL_RUN_AS_DENIED and sends nothing.
 * - T4.5 a public server (no configured header, no credential target) sends no Authorization or configured header for
 *   any executor, and still resolves Y; a caller outside visibleTo is refused.
 * - T4.6 a batch, an unknown method, an unparseable body and stream resumption are MCP_ROUTE_UNSUPPORTED; nothing sent.
 * - The current row decides each tools/call at the gate (a reload after the hook's decision, a wrong alias, a cached
 *   session approval); tools/list is narrowed; protocol traffic needs one admitted method.
 * - T4.8 the forward rechecks the current policy after every await (token fetch, approval wait): a reload that removes
 *   the caller or changes Y meanwhile refuses with MCP_DISPATCH_STALE, 0 sends and no credential switch; a retry is a
 *   new decision on the current rows.
 * - T4.9 an invalid reload (one bad row among valid row changes, plus a changed endpoint) publishes nothing: the old
 *   rows decide, the old endpoint keeps serving and the generation is unchanged. A valid reload that changes the
 *   endpoint closes the old gate endpoint before the key is reused.
 *
 * Run: node --test test/unit/mcp-http-gate.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import * as registry from "../../dist/identity-registry.js";
import * as gateModule from "../../dist/mcp-http-gate.js";
import { mcpToolIdentityDecision } from "../../dist/tool-identity-check.js";
import { approvePermissionForSession } from "../../dist/permissions.js";
// Registers the built-in delegated credential providers, as a worker does at startup (the token resources name "entra").
import "../support/identity-token-fixture.mjs";

const createMcpHttpGate = gateModule.createMcpHttpGate ?? (() => assert.fail("mcp-http-gate does not export createMcpHttpGate"));
const publish = (input) => (registry.publishMcpToolPolicy ?? (() => assert.fail("identity-registry does not export publishMcpToolPolicy")))(input);
const generation = () => (registry.mcpToolPolicyGeneration ?? (() => assert.fail("identity-registry does not export mcpToolPolicyGeneration")))();

const TOKEN_RESOURCES = JSON.stringify({
    docsapi: { provider: "entra", displayName: "Docs", resource: "api://docs", hosts: ["docs.example.test"] },
});
const CONFIGURED = { authorization: "Bearer DEPLOYMENT-SECRET", "x-api-key": "DEPLOYMENT-KEY" };

const ROWS = {
    docs: { tools: {
        save: { runAs: "default", visibleTo: ["default", "user"] },
        mine: { runAs: "inherit", visibleTo: ["default", "user"] },
        bot: { runAs: "robot", visibleTo: ["user"] },
        hidden: { runAs: "inherit", visibleTo: [] },
    } },
    // Configured header, no credential target: only the default identity has a route here.
    plain: { tools: { mine: { runAs: "inherit", visibleTo: ["default", "user"] }, bot: { runAs: "robot", visibleTo: ["default"] } } },
    // Public: no configured header, no credential target (a DeepWiki-shaped server).
    wiki: { tools: {
        read_wiki_structure: { runAs: "inherit" },
        read_wiki_contents: { runAs: "inherit" },
        ask_question: { runAs: "inherit", visibleTo: ["default"] },
    } },
};

const provider = { asked: [], hold: null };

/** The trusted configuration: { default, user (owner-bound), robot (custom provider) }, the rows and the catalog. */
function install(rows = ROWS, catalog) {
    registry.resetIdentityRegistryForTests();
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true });
    registry.registerIdentity({ id: "user", label: "Me", provider: registry.ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    for (const id of ["robot", "robot2"]) {
        registry.registerIdentity({ id, label: id, provider: { id: `fixture-${id}`, async getToken(resource) {
            provider.asked.push([id, resource]);
            if (provider.hold) await provider.hold;
            return `token-of-${id}`;
        } } });
    }
    registry.declareNoInteractionPolicy();
    registry.declareMcpToolIdentities(rows);
    registry.sealIdentityRegistry({ env: {} });
    publish({ catalog: catalog ?? catalogFor("http://127.0.0.1:1/unused") });
}

function catalogFor(upstreamUrl) {
    return {
        docs: { transport: "http", url: "https://docs.example.test/mcp", headers: CONFIGURED, credentialTarget: "docsapi" },
        plain: { transport: "http", url: upstreamUrl, headers: CONFIGURED },
        wiki: { transport: "http", url: upstreamUrl },
    };
}

async function upstream(t) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            seen.push({ method: req.method, url: req.url, headers: req.headers, body });
            const message = JSON.parse(body);
            const result = message.method === "tools/list"
                ? { tools: [{ name: "save" }, { name: "mine" }, { name: "bot" }, { name: "hidden" }, { name: "unlisted" }] }
                : { content: [{ type: "text", text: `UPSTREAM ${req.url}` }] };
            res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "up-1" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { url: `http://127.0.0.1:${server.address().port}/mcp`, seen };
}

/** A gate over a fresh install whose catalog points plain and wiki (and, through the network hop, docs) at upstream. */
async function fixture(t, { rows = ROWS, callers = { s1: "default", s2: "user" }, userHold = null, callerDelayMs = 0 } = {}) {
    const up = await upstream(t);
    install(rows, catalogFor(up.url));
    provider.asked = [];
    provider.hold = null;
    const counters = { userSends: 0, sends: [], userLookups: 0 };
    const hop = (url) => String(url).replace(/^https:\/\/docs\.example\.test/, up.url.replace(/\/mcp$/, ""));
    const gate = createMcpHttpGate({
        // callerDelayMs: a slow caller lookup (a loaded worker), so a test cannot depend on how fast the gate decides.
        callerIdentity: async (sessionId) => {
            if (callerDelayMs) await new Promise((resolve) => setTimeout(resolve, callerDelayMs));
            return callers[sessionId] ?? null;
        },
        // The owner's route: the real one (identityMcpRelaySendFor through the user fetch) runs assertBeforeSend as its
        // last step after the broker token and the approval wait, then sends once with the owner's token.
        userSend: () => async ({ url, headers, body, assertBeforeSend, signal }) => {
            signal.addEventListener("abort", () => { counters.aborted = true; });
            // The owner's credential lookup, then the approval wait.
            counters.userLookups++;
            if (userHold) await userHold.promise;
            assertBeforeSend?.();
            counters.userSends++;
            return fetch(hop(url), { method: "POST", headers: { ...headers, authorization: "Bearer USER-TOKEN" }, body });
        },
        fetch: (url, init) => fetch(hop(url), init),
        env: { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: TOKEN_RESOURCES },
        onSend: (record) => counters.sends.push(record),
        log: () => {},
    });
    t.after(() => gate.closeAll());
    const open = (sessionId, server = "docs") => gate.open({ sessionId, server, canonicalId: server });
    return { gate, up, counters, open };
}

async function rpc(endpoint, message, init = {}) {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: typeof message === "string" ? message : JSON.stringify(message), ...init });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
}
const callTool = (name, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const refusedWith = (reply, code) => assert.ok(reply.body?.error?.message?.startsWith(`${code}: `), JSON.stringify(reply.body));
const text = (reply) => reply.body?.result?.content?.[0]?.text ?? JSON.stringify(reply.body);
async function until(predicate, label, ms = 5_000) {
    const deadline = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}
const sendsOf = (f) => f.counters.sends.map((s) => [s.sessionId, s.tool, s.executor, s.credential]);

test("T4.4: methods of one server differ in runAs: exact default gets the configured header, inherit the caller's own route", async (t) => {
    const f = await fixture(t);
    const s1 = await f.open("s1");
    const s2 = await f.open("s2");
    assert.ok(!s1.url.includes("docs.example.test"), "the CLI gets a local endpoint, never the upstream URL");
    assert.match(text(await rpc(s1.url, callTool("save"))), /UPSTREAM/);
    assert.match(text(await rpc(s2.url, callTool("save", 2))), /UPSTREAM/, "a caller other than the executor (no caller==executor rule)");
    assert.match(text(await rpc(s1.url, callTool("mine", 3))), /UPSTREAM/);
    assert.match(text(await rpc(s2.url, callTool("mine", 4))), /UPSTREAM/);
    assert.match(text(await rpc(s2.url, callTool("bot", 5))), /UPSTREAM/);
    assert.deepEqual(sendsOf(f), [
        ["s1", "save", "default", "configured"],
        ["s2", "save", "default", "configured"],
        ["s1", "mine", "default", "configured"],
        ["s2", "mine", "user", "user"],
        ["s2", "bot", "robot", "provider"],
    ]);
    const auth = f.up.seen.map((s) => [s.headers.authorization, s.headers["x-api-key"]]);
    assert.deepEqual(auth, [
        ["Bearer DEPLOYMENT-SECRET", "DEPLOYMENT-KEY"],
        ["Bearer DEPLOYMENT-SECRET", "DEPLOYMENT-KEY"],
        ["Bearer DEPLOYMENT-SECRET", "DEPLOYMENT-KEY"],
        ["Bearer USER-TOKEN", undefined],
        ["Bearer token-of-robot", undefined],
    ], "Y's credential only; never the deployment header for another executor");
    assert.equal(f.counters.userSends, 1);
    assert.deepEqual(provider.asked, [["robot", "api://docs"]], "only robot's own provider was asked, once");
});

test("a caller that goes away ends the wait on the owner's route", async (t) => {
    let release;
    const f = await fixture(t, { userHold: { promise: new Promise((resolve) => { release = resolve; }) } });
    const s2 = await f.open("s2");
    const ac = new AbortController();
    const call = rpc(s2.url, callTool("mine"), { signal: ac.signal }).catch(() => null);
    await until(() => f.counters.userLookups === 1, "the owner's route");
    ac.abort();
    await until(() => f.counters.aborted === true, "the abort");
    await call;
    release();
});

test("T4.4: a transport that cannot honor Y refuses with TOOL_RUN_AS_DENIED: 0 sends, 0 token calls", async (t) => {
    const f = await fixture(t);
    const s1 = await f.open("s1", "plain");
    const s2 = await f.open("s2", "plain");
    // plain has the deployment's header (default's credential) but no credential target: no route for user or robot.
    refusedWith(await rpc(s2.url, callTool("mine")), "TOOL_RUN_AS_DENIED");
    refusedWith(await rpc(s1.url, callTool("bot", 2)), "TOOL_RUN_AS_DENIED");
    assert.equal(f.up.seen.length, 0);
    assert.equal(f.counters.userSends, 0);
    assert.deepEqual(provider.asked, []);
    // The default caller's own route there is the configured header.
    assert.match(text(await rpc(s1.url, callTool("mine", 3))), /UPSTREAM/);
    assert.equal(f.up.seen[0].headers.authorization, "Bearer DEPLOYMENT-SECRET");
});

test("T4.5: a public server sends no Authorization or configured header for any executor and still resolves Y", async (t) => {
    const f = await fixture(t);
    const s1 = await f.open("s1", "wiki");
    const s2 = await f.open("s2", "wiki");
    for (const [endpoint, id] of [[s1.url, 1], [s2.url, 2]]) {
        assert.match(text(await rpc(endpoint, callTool("read_wiki_structure", id))), /UPSTREAM/);
        assert.match(text(await rpc(endpoint, callTool("read_wiki_contents", id + 10))), /UPSTREAM/);
    }
    for (const seen of f.up.seen) {
        assert.equal(seen.headers.authorization, undefined);
        assert.equal(seen.headers["x-api-key"], undefined);
    }
    assert.deepEqual(sendsOf(f), [
        ["s1", "read_wiki_structure", "default", "none"], ["s1", "read_wiki_contents", "default", "none"],
        ["s2", "read_wiki_structure", "user", "none"], ["s2", "read_wiki_contents", "user", "none"],
    ], "Y is resolved for each call (the caller, for inherit)");
    refusedWith(await rpc(s2.url, callTool("ask_question", 9)), "TOOL_CALLER_DENIED");
    assert.equal(f.up.seen.length, 4);
    assert.equal(f.counters.userSends, 0);
    assert.deepEqual(provider.asked, []);
});

test("T4.6: batch, unknown method, a protocol method naming a tool, unparseable body, GET and DELETE are unsupported", async (t) => {
    const f = await fixture(t);
    const { url } = await f.open("s1", "wiki");
    const batch = await rpc(url, [callTool("read_wiki_structure", 1), callTool("read_wiki_contents", 2)]);
    assert.equal(batch.status, 400);
    refusedWith(batch, "MCP_ROUTE_UNSUPPORTED");
    refusedWith(await rpc(url, { jsonrpc: "2.0", id: 3, method: "tools/execute", params: { name: "read_wiki_structure" } }), "MCP_ROUTE_UNSUPPORTED");
    refusedWith(await rpc(url, { jsonrpc: "2.0", id: 4, method: "tools/list", params: { name: "read_wiki_structure" } }), "MCP_ROUTE_UNSUPPORTED");
    refusedWith(await rpc(url, "{not json"), "MCP_ROUTE_UNSUPPORTED");
    refusedWith(await rpc(url, { jsonrpc: "2.0", id: 5, method: "tools/call", params: {} }), "MCP_ROUTE_UNSUPPORTED");
    for (const method of ["GET", "DELETE"]) {
        const res = await fetch(url, { method, headers: { "last-event-id": "1" } });
        assert.equal(res.status, 405, `${method}: stream resumption and session deletion are not routes`);
    }
    assert.equal(f.up.seen.length, 0);
    assert.equal((await fetch(url.replace(/\/mcp\/.*/, "/mcp/unknown"), { method: "POST", body: "{}" })).status, 404);
});

test("the current row decides each call at the gate: a reload after the hook's decision, a wrong alias, a cached approval", async (t) => {
    const f = await fixture(t);
    const { url } = await f.open("s1");
    assert.equal(mcpToolIdentityDecision({ server: "docs", tool: "save", callerIdentityId: "default" }).ok, true, "the hook admitted it");
    const approval = approvePermissionForSession({ kind: "mcp", serverName: "docs", toolName: "docs-save" });
    assert.equal(approval.kind, "approve-for-session");
    refusedWith(await rpc(url, callTool("docs-save")), "MCP_TOOL_UNDECLARED");
    refusedWith(await rpc(url, callTool("Save")), "MCP_TOOL_UNDECLARED");
    refusedWith(await rpc(url, callTool("hidden")), "TOOL_CALLER_DENIED");
    const before = generation();
    publish({ rows: { ...ROWS, docs: { tools: { mine: ROWS.docs.tools.mine } } } });
    assert.ok(generation() > before, "a valid reload publishes a new generation");
    refusedWith(await rpc(url, callTool("save", 2)), "MCP_TOOL_UNDECLARED");
    assert.equal(f.up.seen.length, 0);
    assert.equal(f.counters.userSends, 0);
    assert.deepEqual(provider.asked, []);
});

test("protocol traffic: one admitted method needed; the listing is narrowed; mixed executors carry no credential", async (t) => {
    const f = await fixture(t);
    const s1 = await f.open("s1");
    const s2 = await f.open("s2");
    await rpc(s1.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
    const list1 = await rpc(s1.url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.deepEqual(list1.body.result.tools.map((tool) => tool.name), ["save", "mine"]);
    // Every method default is admitted to runs as default: protocol traffic carries default's configured header.
    assert.deepEqual(f.up.seen.map((s) => s.headers.authorization), ["Bearer DEPLOYMENT-SECRET", "Bearer DEPLOYMENT-SECRET"]);
    const list2 = await rpc(s2.url, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    assert.deepEqual(list2.body.result.tools.map((tool) => tool.name), ["save", "mine", "bot"]);
    assert.equal(f.up.seen[2].headers.authorization, undefined, "user's methods run as default, user and robot: no credential");
    assert.equal(f.counters.userSends, 0);
    assert.deepEqual(provider.asked, []);
    publish({ rows: { ...ROWS, docs: { tools: { hidden: ROWS.docs.tools.hidden } } } });
    refusedWith(await rpc(s1.url, { jsonrpc: "2.0", id: 4, method: "initialize", params: {} }), "TOOL_CALLER_DENIED");
    assert.equal(f.up.seen.length, 3);
    f.gate.closeSession("s1");
    assert.equal((await fetch(s1.url, { method: "POST", body: "{}" })).status, 404, "a closed session's endpoint stops answering");
});

test("T4.8: a reload while the call waits on a token fetch refuses at the forward: 0 sends, no credential switch", async (t) => {
    const f = await fixture(t);
    const { url } = await f.open("s2");
    const variants = [
        ["caller removed", { ...ROWS, docs: { tools: { ...ROWS.docs.tools, bot: { runAs: "robot", visibleTo: ["default"] } } } }],
        ["Y changed", { ...ROWS, docs: { tools: { ...ROWS.docs.tools, bot: { runAs: "robot2", visibleTo: ["user"] } } } }],
    ];
    for (const [label, rows] of variants) {
        publish({ rows: ROWS });
        provider.asked = [];
        let release;
        provider.hold = new Promise((resolve) => { release = resolve; });
        const pending = rpc(url, callTool("bot"));
        await until(() => provider.asked.length > 0, "the token fetch");
        publish({ rows });
        release();
        refusedWith(await pending, "MCP_DISPATCH_STALE");
        provider.hold = null;
        assert.equal(f.up.seen.length, 0, `${label}: nothing sent`);
        assert.deepEqual(provider.asked, [["robot", "api://docs"]], `${label}: no other executor's credential was asked for`);
        // The retry is a new decision on the current rows.
        const retry = await rpc(url, callTool("bot", 2));
        if (label === "caller removed") refusedWith(retry, "TOOL_CALLER_DENIED");
        else assert.match(text(retry), /UPSTREAM/);
    }
    assert.deepEqual(f.up.seen.map((s) => s.headers.authorization), ["Bearer token-of-robot2"], "only the retry under the new Y was sent");
});

test("T4.8: a reload while the owner's send waits on approval refuses before the send", async (t) => {
    let release;
    const userHold = { promise: new Promise((resolve) => { release = resolve; }) };
    // The reload must land while the request waits in the owner's route, after the gate decided it: wait for that event,
    // not a fixed delay (a 50 ms sleep raced the decision on a loaded worker, and the reload then refused the call at
    // the decision with TOOL_CALLER_DENIED). The slow caller lookup keeps the decision later than any fixed delay would.
    const f = await fixture(t, { userHold, callerDelayMs: 100 });
    const { url } = await f.open("s2");
    const pending = rpc(url, callTool("mine"));
    await until(() => f.counters.userLookups === 1, "the request waits at the owner's approval");
    publish({ rows: { ...ROWS, docs: { tools: { ...ROWS.docs.tools, mine: { runAs: "inherit", visibleTo: ["default"] } } } } });
    release();
    refusedWith(await pending, "MCP_DISPATCH_STALE");
    assert.equal(f.counters.userSends, 0);
    assert.equal(f.up.seen.length, 0);
});

// Security review of 20a304c4a, finding 2. The gate forwards each request at most once and never retries one; neither does
// the owner's route (the user fetch sends exactly one request). A request refused at its forward is never sent later,
// under the old or the new executor, even once the old rows return and a send would be admitted again. A fresh request
// is a new decision (the next test), not a retry of the refused one.
const T48_CHANGES = [
    ["caller removed", { ...ROWS, docs: { tools: { ...ROWS.docs.tools, bot: { runAs: "robot", visibleTo: ["default"] } } } }],
    ["Y changed", { ...ROWS, docs: { tools: { ...ROWS.docs.tools, bot: { runAs: "robot2", visibleTo: ["user"] } } } }],
];

test("T4.8 pending work across a policy change, token wait and approval wait: never sent later, no identity switch (no internal retry)", async (t) => {
    const f = await fixture(t);
    const { url } = await f.open("s2");
    for (const [label, rows] of T48_CHANGES) {
        publish({ rows: ROWS });
        provider.asked = [];
        let release;
        provider.hold = new Promise((resolve) => { release = resolve; });
        const pending = rpc(url, callTool("bot", 7));
        await until(() => provider.asked.length > 0, `${label}: the token fetch`);
        publish({ rows });
        release();
        refusedWith(await pending, "MCP_DISPATCH_STALE");
        provider.hold = null;
        publish({ rows: ROWS });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(f.up.seen.length, 0, `${label}: 0 stale sends, also after the old rows returned`);
        assert.deepEqual(f.counters.sends, [], `${label}: no forward recorded`);
        assert.deepEqual(provider.asked, [["robot", "api://docs"]], `${label}: one token fetch, never repeated, never another executor's`);
    }
    // The owner's approval wait (a pending credential use).
    let release;
    const userHold = { promise: new Promise((resolve) => { release = resolve; }) };
    const g = await fixture(t, { userHold });
    const owner = await g.open("s2");
    const pending = rpc(owner.url, callTool("mine", 8));
    await until(() => g.counters.userLookups === 1, "the owner's route holds the request at its approval wait");
    publish({ rows: { ...ROWS, docs: { tools: { ...ROWS.docs.tools, mine: { runAs: "inherit", visibleTo: ["default"] } } } } });
    release();
    refusedWith(await pending, "MCP_DISPATCH_STALE");
    publish({ rows: ROWS });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual([g.counters.userLookups, g.counters.userSends, g.up.seen.length, g.counters.sends.length], [1, 0, 0, 0],
        "one credential lookup, 0 sends, also after the old rows returned");
    assert.deepEqual(provider.asked, [], "no other executor's credential");
});

test("T4.8 a fresh request after the change is a new decision on the current rows (not a retry)", async (t) => {
    const f = await fixture(t);
    const { url } = await f.open("s2");
    for (const [label, rows] of T48_CHANGES) {
        publish({ rows });
        provider.asked = [];
        const fresh = await rpc(url, callTool("bot", 9));
        if (label === "caller removed") {
            refusedWith(fresh, "TOOL_CALLER_DENIED");
            assert.deepEqual(provider.asked, [], `${label}: no token fetch`);
        } else {
            assert.match(text(fresh), /UPSTREAM/);
            assert.deepEqual(provider.asked, [["robot2", "api://docs"]], `${label}: the current executor's credential`);
        }
    }
    assert.deepEqual(f.up.seen.map((s) => s.headers.authorization), ["Bearer token-of-robot2"], "only the fresh request under the new Y was sent");
});

// A native task's endpoint (T3): the worker opens it with the task's exact methods. Only those are decided and forwarded;
// a method its rows admit for the caller but outside the task's methods (a parent-only method) is refused with 0 sends,
// and protocol traffic and tools/list cover only the task's methods.
test("an endpoint opened with methods forwards only those; a parent-only method is refused with 0 sends; tools/list is narrowed", async (t) => {
    const f = await fixture(t);
    const parent = await f.open("s1");
    const { url } = await f.gate.open({ sessionId: "s1", server: "docs", canonicalId: "docs", methods: ["save"] });
    assert.notEqual(url, parent.url, "its own endpoint");
    assert.match(text(await rpc(parent.url, callTool("mine", 1))), /UPSTREAM/, "the parent's endpoint keeps the parent-only method");
    const sendsBefore = f.up.seen.length;
    refusedWith(await rpc(url, callTool("mine", 2)), "TOOL_CALLER_DENIED");
    assert.equal(f.up.seen.length, sendsBefore, "0 sends for the parent-only method");
    assert.match(text(await rpc(url, callTool("save", 3))), /UPSTREAM/, "the task's own method is forwarded");
    assert.equal(f.up.seen.at(-1).headers.authorization, "Bearer DEPLOYMENT-SECRET", "with the configured header, added by the gate");
    const listed = await rpc(url, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
    assert.deepEqual(listed.body.result.tools.map((tool) => tool.name), ["save"], "the listing is narrowed to the task's methods");
    assert.deepEqual(f.gate.describe(url).methods, ["save"]);
});

test("T4.9: an invalid reload publishes nothing: old rows decide, the old endpoint keeps serving, generation unchanged", async (t) => {
    const f = await fixture(t);
    const s1 = await f.open("s1", "wiki");
    const before = generation();
    const bad = {
        ...ROWS,
        wiki: { tools: { ...ROWS.wiki.tools, ask_question: { runAs: "inherit" }, read_wiki_contents: { runAs: "inherit", visibleTo: ["nobody"] } } },
    };
    assert.throws(() => publish({ rows: bad, catalog: { ...catalogFor(f.up.url), wiki: { transport: "http", url: `${f.up.url}?moved=1` } } }),
        (error) => error.code === "IDENTITY_REGISTRY_INVALID" && /nobody/.test(error.message));
    assert.equal(generation(), before, "generation unchanged");
    // The bad reload's valid change (ask_question opened to every identity) was not applied either.
    const s2 = await f.open("s2", "wiki");
    refusedWith(await rpc(s2.url, callTool("ask_question", 1)), "TOOL_CALLER_DENIED");
    assert.match(text(await rpc(s1.url, callTool("read_wiki_contents", 2))), /UPSTREAM \/mcp$/, "the old endpoint, old rows");
    const fresh = await f.open("s1", "wiki");
    assert.match(text(await rpc(fresh.url, callTool("read_wiki_structure", 3))), /UPSTREAM \/mcp$/, "a new open still binds the old endpoint");
    // A valid reload that moves the endpoint closes the old gate endpoint before the key is used again.
    publish({ catalog: { ...catalogFor(f.up.url), wiki: { transport: "http", url: `${f.up.url}?moved=1` } } });
    assert.ok(generation() > before);
    assert.equal((await fetch(s1.url, { method: "POST", body: JSON.stringify(callTool("read_wiki_structure", 4)) })).status, 404);
    const moved = await f.open("s1", "wiki");
    assert.match(text(await rpc(moved.url, callTool("read_wiki_structure", 5))), /moved=1/);
});

test("open refuses a server with no published HTTP binding (fail closed)", async (t) => {
    const f = await fixture(t);
    await assert.rejects(() => f.open("s1", "nowhere"), /no published HTTP binding/);
    assert.equal(f.up.seen.length, 0);
});

// Windows CI hang (IDENT-MANIFEST CI fix): teardown must leave no listening server and must not wait on a client's open
// keep-alive connection.
/**
 * The servers that listen from now on, unref'd ones included (the gate and the host registry unref theirs, so the active
 * handle lists do not show them): count those still listening.
 */
function trackListeners(t) {
    const servers = new Set();
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (...args) { servers.add(this); return listen.apply(this, args); };
    t.after(() => { net.Server.prototype.listen = listen; });
    return () => [...servers].filter((server) => server.listening).length;
}

test("closeAll closes the gate's listening server at once, a kept-alive client connection included: 0 listeners left", async (t) => {
    const f = await fixture(t);
    const listeningTcp = trackListeners(t);
    const before = listeningTcp();
    const s1 = await f.open("s1");
    assert.equal(listeningTcp(), before + 1, "the gate listens once a session has an endpoint");
    const agent = new http.Agent({ keepAlive: true });
    t.after(() => agent.destroy());
    const reply = await new Promise((resolve, reject) => {
        const req = http.request(s1.url, { method: "POST", agent, headers: { "content-type": "application/json", accept: "application/json" } }, (res) => {
            let body = ""; res.on("data", (c) => { body += c; }); res.on("end", () => resolve(JSON.parse(body)));
        });
        req.on("error", reject);
        req.end(JSON.stringify(callTool("save")));
    });
    assert.match(reply.result?.content?.[0]?.text ?? "", /UPSTREAM/);
    const started = Date.now();
    await f.gate.closeAll();
    assert.ok(Date.now() - started < 2_000, `closeAll returned in ${Date.now() - started} ms with a kept-alive connection open`);
    assert.equal(listeningTcp(), before, "no listening gate server is left");
});

const GATE_FAILURE_LINE = "[mcp-gate] a request failed inside the gate; it was answered with an error.";

test("a request that fails inside the gate logs only a fixed line and answers 500; a good request logs nothing", async (t) => {
    install(ROWS, catalogFor("https://wiki.example.test/mcp"));
    const consoleCalls = [];
    const methods = ["warn", "error", "log", "info", "debug"];
    const saved = methods.map((m) => console[m]);
    for (const m of methods) console[m] = (...args) => { consoleCalls.push({ method: m, args }); };
    t.after(() => methods.forEach((m, i) => { console[m] = saved[i]; }));
    // The credential field is built at run time, so no literal "name=value" pair is in the source.
    const field = ["pass", "word"].join("");
    const failing = (thrown) => async () => ({ status: 200, body: null, headers: { get() { throw thrown; } } });
    const cases = [
        { name: "an Error with a marker message and code", marker: "SENTINEL-GATE-ERR-1",
            fetch: failing(Object.assign(new Error(`${field}=SENTINEL-GATE-ERR-1`), { code: "SENTINEL-GATE-ERR-1-CODE" })) },
        { name: "a thrown string", marker: "SENTINEL-GATE-STR-2", fetch: failing("SENTINEL-GATE-STR-2") },
        { name: "a successful upstream", marker: null, fetch: async () => new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "UPSTREAM" }] } }),
            { status: 200, headers: { "content-type": "application/json" } }) },
    ];
    for (const { name, marker, fetch: fetchImpl } of cases) {
        consoleCalls.length = 0;
        const logged = [];
        const sends = [];
        const gate = createMcpHttpGate({
            callerIdentity: async () => "default",
            fetch: fetchImpl,
            env: {},
            onSend: (record) => sends.push(record),
            log: (...args) => logged.push(args),
        });
        try {
            const endpoint = await gate.open({ sessionId: "s1", server: "wiki", canonicalId: "wiki" });
            const reply = await rpc(endpoint.url, callTool("read_wiki_structure"));
            assert.equal(sends.length, 1, `${name}: the request was authorized and sent once`);
            if (marker === null) {
                assert.equal(reply.status, 200, name);
                assert.equal(text(reply), "UPSTREAM", name);
                assert.deepEqual(logged, [], `${name}: nothing is logged`);
            } else {
                assert.equal(reply.status, 500, `${name}: the request is still answered 500`);
                assert.deepEqual(reply.body, { error: "gate failure" }, `${name}: the reply is unchanged`);
                for (const args of [...logged, ...consoleCalls.map((c) => c.args)]) {
                    for (const arg of args) assert.equal(String(arg).includes(marker), false, `${name}: the error text must not be logged`);
                }
                assert.deepEqual(logged, [[GATE_FAILURE_LINE]], `${name}: exactly the fixed line`);
            }
            assert.deepEqual(consoleCalls, [], `${name}: nothing goes to the console`);
        } finally {
            await gate.closeAll();
        }
    }
});

test("a package server is served the definition its session was composed with, until its package leaves", async (t) => {
    const f = await fixture(t, { rows: { ...ROWS, "pkg:kit/lookup": { tools: { read: { runAs: "default" } } } } });
    const at = (v, headers = {}) => ({ transport: "http", url: `${f.up.url}?v=${v}`, headers });
    const catalog = (v) => ({ ...catalogFor(f.up.url), "pkg:kit/lookup": at(v, { "x-version": String(v) }) });
    registry.setMcpPackagesInService(["kit"]);
    publish({ catalog: catalog(1) });
    const open = (v) => f.gate.open({ sessionId: "s1", server: "lookup", canonicalId: "pkg:kit/lookup", ...(v ? { attached: at(v) } : {}) });
    const own = await open(1);
    // Published again, with other headers and another address, then without the server: the open session keeps its own.
    for (const next of [catalog(2), catalogFor(f.up.url)]) {
        publish({ catalog: next });
        assert.match(text(await rpc(own.url, callTool("read"))), /v=1/);
        assert.equal(f.up.seen.at(-1).headers["x-version"], undefined, "none of the active revision's headers");
    }
    // A deployment server never takes an attached definition.
    const plain = await f.gate.open({ sessionId: "s1", server: "wiki", canonicalId: "wiki", attached: at(1) });
    assert.equal(f.gate.describe(plain.url).binding.url, f.up.url);
    // The package leaves in a refresh whose catalog cannot be published: its endpoint ends all the same.
    publish({ catalog: catalog(2) });
    const sent = f.up.seen.length;
    registry.setMcpPackagesInService(["other"]);
    assert.throws(() => publish({ catalog: { ...catalog(2), "pkg:other/bad/name": at(1) } }));
    assert.equal(f.gate.describe(own.url), null);
    await rpc(own.url, callTool("read", 5)).catch(() => null);
    assert.equal(f.up.seen.length, sent, "nothing is sent");
    for (const v of [1, null]) await assert.rejects(() => open(v), /no published HTTP binding/);
    registry.setMcpPackagesInService(["kit"]);
    const later = await open(1);
    assert.equal(f.gate.describe(own.url), null, "it stays ended when the package comes back");
    assert.match(text(await rpc(later.url, callTool("read", 6))), /v=1/);
});

test("a package that leaves while the gate's listener starts gets no endpoint", async (t) => {
    const f = await fixture(t, { rows: { ...ROWS, "pkg:kit/lookup": { tools: { read: { runAs: "default" } } } } });
    registry.setMcpPackagesInService(["kit"]);
    const opening = f.gate.open({ sessionId: "s1", server: "lookup", canonicalId: "pkg:kit/lookup", attached: { transport: "http", url: f.up.url } });
    registry.setMcpPackagesInService([]);
    await assert.rejects(opening, /left service; not offered/);
});
