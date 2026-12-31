/**
 * ASME-DELEAK 3b (Q3): MCP access by the exact registered caller name.
 *
 * Two registrations on the same provider (alpha and beta, both owner-token-broker) are two callers, never one
 * "Run-as-me context". A server serves exactly the identities that its method rows (visibleTo) name; it has no list of its
 * own. The rows are checked at
 * discovery and again on every call (decision, protocol admission, HTTP gate, STDIO host, relay): a denied caller causes
 * no credential request, no process start and no send.
 *
 * Run: node --test test/unit/mcp-exact-caller.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as registry from "../../dist/identity-registry.js";
import { mcpToolIdentityDecision } from "../../dist/tool-identity-check.js";
import { mcpProtocolAdmission } from "../../dist/mcp-dispatch.js";
import { createMcpHttpGate } from "../../dist/mcp-http-gate.js";
import { createStdioHostRegistry } from "../../dist/stdio-host.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { SessionManager } from "../../dist/session-manager.js";
import { runAsMeEligibility } from "../../dist/identity-eligibility.js";
import { runAsMeAdmittingPaths } from "../../dist/identity-mcp-paths.js";
import { shimClient } from "../helpers/stdio-shim-client.mjs";
import "../support/identity-token-fixture.mjs";

const BOUNDED = Object.freeze({ timeout: 60_000 });
const STDIO_SERVER = fileURLToPath(new URL("../helpers/stdio-host-mcp.mjs", import.meta.url));
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const OWNED = { ownerBound: true, sharing: "private" };

/** default (ambient), alpha and beta (both owner-token-broker, owner-bound); `extra` registers more. */
function install({ extra = [], only = false } = {}) {
    registry.resetIdentityRegistryForTests();
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true });
    if (!only) {
        registry.registerIdentity({ id: "alpha", label: "Alpha", provider: registry.ownerTokenBrokerProvider(), policy: OWNED });
        registry.registerIdentity({ id: "beta", label: "Beta", provider: registry.ownerTokenBrokerProvider(), policy: OWNED });
    }
    for (const reg of extra) registry.registerIdentity(reg);
    registry.declareNoInteractionPolicy();
    registry.sealIdentityRegistry({ env: {} });
}
test.afterEach(() => registry.resetIdentityRegistryForTests());

const code = (reply) => reply?.error?.data?.code ?? String(reply?.error?.message ?? "").split(":")[0];
const until = async (predicate, label, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > end) assert.fail(`timed out: ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
};

// ─── The decision every path uses ────────────────────────────────

test("two identities on one provider: a server whose methods name only alpha refuses beta for every method (decision and protocol admission)", () => {
    install();
    const row = { runAs: "inherit", visibleTo: ["alpha"] };
    registry.publishMcpToolPolicy({
        rows: { s: { tools: { read: row, write: row } } },
        catalog: { s: { transport: "http", url: "http://127.0.0.1:1/unused" } },
    });
    for (const tool of ["read", "write"]) {
        const ok = mcpToolIdentityDecision({ server: "s", tool, callerIdentityId: "alpha" });
        assert.equal(ok.ok, true, JSON.stringify(ok));
        const denied = mcpToolIdentityDecision({ server: "s", tool, callerIdentityId: "beta" });
        assert.equal(denied.ok, false, `beta must not call s/${tool}: its methods name only alpha`);
        assert.equal(denied.code, "TOOL_CALLER_DENIED");
    }
    assert.deepEqual([...mcpProtocolAdmission("s", "alpha").tools].sort(), ["read", "write"]);
    assert.equal(mcpProtocolAdmission("s", "beta").tools.size, 0, "beta is admitted to none of s's methods");
    // A method without a row stays undeclared for everyone.
    assert.equal(mcpToolIdentityDecision({ server: "s", tool: "other", callerIdentityId: "alpha" }).code, "MCP_TOOL_UNDECLARED");
    assert.equal(mcpToolIdentityDecision({ server: "s", tool: "other", callerIdentityId: "beta" }).code, "MCP_TOOL_UNDECLARED");
});

test("a server serves the union of its method rows; the row still decides each call; a package's server serves the default identity only", () => {
    install();
    const http = (path) => ({ transport: "http", url: `http://127.0.0.1:1/${path}` });
    registry.publishMcpToolPolicy({
        rows: { s: { tools: { read: { runAs: "inherit", visibleTo: ["alpha", "beta"] }, write: { runAs: "inherit", visibleTo: ["alpha"] } } },
            open: { tools: { read: { runAs: "inherit" } } }, shut: { tools: { read: { runAs: "inherit", visibleTo: [] } } },
            "pkg:p1/x": { tools: { read: { runAs: "inherit", visibleTo: ["default", "alpha"] } } } },
        catalog: { s: http("s"), open: http("open"), shut: http("shut"), "pkg:p1/x": http("x"), none: http("none") },
    });
    const members = (server) => [...registry.mcpServerMembers(server)].sort();
    assert.deepEqual(members("s"), ["alpha", "beta"]);
    assert.deepEqual(members("open"), [...registry.identityRegistry().ids()].sort(), "no visibleTo: every registered identity");
    for (const server of ["pkg:p1/x", "shut", "none"]) assert.deepEqual(members(server), ["default"], server);
    const call = (server, tool, callerIdentityId) => mcpToolIdentityDecision({ server, tool, callerIdentityId });
    assert.equal(call("s", "read", "beta").ok, true);
    assert.equal(call("s", "write", "beta").code, "TOOL_CALLER_DENIED");
    assert.equal(call("s", "read", "default").code, "TOOL_CALLER_DENIED");
    assert.equal(call("shut", "read", "default").code, "TOOL_CALLER_DENIED");
    assert.equal(call("pkg:p1/x", "read", "default").ok, true);
    assert.equal(call("pkg:p1/x", "read", "alpha").code, "TOOL_CALLER_DENIED");
});

// ─── HTTP gate ───────────────────────────────────────────────────

async function upstream(t) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            seen.push(body);
            const message = JSON.parse(body);
            const result = message.method === "tools/list" ? { tools: [{ name: "read" }] } : { content: [{ type: "text", text: "UPSTREAM" }] };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { url: `http://127.0.0.1:${server.address().port}/mcp`, seen };
}
async function rpc(endpoint, message) {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(message) });
    const text = await res.text();
    return text ? JSON.parse(text) : null;
}
const callTool = (name, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });

test("HTTP gate: beta's call to a server whose methods name only alpha is refused with no credential request and no send", async (t) => {
    const up = await upstream(t);
    install();
    registry.publishMcpToolPolicy({
        rows: { s: { tools: { read: { runAs: "inherit", visibleTo: ["alpha"] } } } },
        catalog: { s: { transport: "http", url: up.url } },
    });
    const callers = { sa: "alpha", sb: "beta" };
    let userSends = 0;
    const gate = createMcpHttpGate({
        callerIdentity: async (sessionId) => callers[sessionId] ?? null,
        userSend: () => async () => { userSends += 1; throw new Error("no credential is requested in this test"); },
        fetch: (url, init) => fetch(url, init),
        log: () => {},
    });
    t.after(() => gate.closeAll());
    const b = await gate.open({ sessionId: "sb", server: "s", canonicalId: "s" });
    assert.equal(code(await rpc(b.url, callTool("read"))), "TOOL_CALLER_DENIED");
    assert.equal(code(await rpc(b.url, { jsonrpc: "2.0", id: 2, method: "initialize", params: {} })), "TOOL_CALLER_DENIED",
        "protocol traffic: beta is admitted to none of s's methods");
    assert.equal(up.seen.length, 0, "nothing was sent for beta");
    assert.equal(userSends, 0, "no credential was requested for beta");
    const a = await gate.open({ sessionId: "sa", server: "s", canonicalId: "s" });
    const reply = await rpc(a.url, callTool("read", 3));
    assert.match(JSON.stringify(reply), /UPSTREAM/, "alpha is forwarded");
});

test("HTTP gate: closing it ends an answer that is still streaming, here and at the upstream", BOUNDED, async (t) => {
    let upstreamClosed = false;
    const server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": open\n\n");
        res.on("close", () => { upstreamClosed = true; });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    install();
    registry.publishMcpToolPolicy({
        rows: { s: { tools: { read: { runAs: "inherit", visibleTo: ["alpha"] } } } },
        catalog: { s: { transport: "http", url: `http://127.0.0.1:${server.address().port}/mcp` } },
    });
    const gate = createMcpHttpGate({ callerIdentity: async () => "alpha", fetch: (url, init) => fetch(url, init), log: () => {} });
    const { url } = await gate.open({ sessionId: "sa", server: "s", canonicalId: "s" });
    const answer = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(callTool("read")) });
    const body = answer.text().catch(() => "ended");
    await gate.closeAll();
    await body;
    await until(() => upstreamClosed, "the upstream request is closed");
});

// ─── STDIO host: warm reuse and revocation ───────────────────────

test("STDIO host: beta never reuses alpha's warm host; revoking alpha reaps it and the next call is refused with no start or send", BOUNDED, async (t) => {
    install();
    const dir = tmp("ps-exact-caller-");
    const logFile = path.join(dir, "server.log");
    const spec = { transport: "stdio", command: process.execPath, args: [STDIO_SERVER, logFile] };
    const row = (visibleTo) => ({ notes: { tools: { read_note: { runAs: "inherit", visibleTo } } } });
    registry.publishMcpToolPolicy({ rows: row(["alpha"]), catalog: { notes: spec } });
    const spawned = [];
    const callers = { sa: "alpha", sb: "beta" };
    const reg = createStdioHostRegistry({
        callerIdentity: async (sessionId) => callers[sessionId] ?? null,
        sessionOwner: async () => null,
        dir: path.join(dir, "sock"),
        killGraceMs: 500,
        workerEnv: { PATH: process.env.PATH },
        onSpawn: (info) => spawned.push(info),
    });
    t.after(async () => { await reg.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
    const serverLog = () => fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
    const open = async (sessionId) => {
        const client = shimClient(t, reg.issue({ sessionId, server: "notes", canonicalId: "notes" }), { env: {} });
        await client.request("initialize", INIT);
        client.notify("notifications/initialized");
        return client;
    };
    const a = await open("sa");
    const first = await a.request("tools/call", { name: "read_note", arguments: {} });
    assert.equal(first.error, undefined, JSON.stringify(first));
    const pid = spawned.at(-1)?.pid;
    assert.equal(spawned.length, 1, "alpha's host started once");
    const calls = () => serverLog().filter((entry) => entry.tool === "read_note").length;
    assert.equal(calls(), 1);

    const b = await open("sb");
    assert.equal(code(await b.request("tools/call", { name: "read_note", arguments: {} })), "TOOL_CALLER_DENIED");
    assert.equal(code(await b.request("tools/list")), "TOOL_CALLER_DENIED");
    assert.equal(spawned.length, 1, "no process for beta");
    assert.equal(calls(), 1, "nothing was sent for beta");

    // Revocation: the method no longer names alpha.
    registry.publishMcpToolPolicy({ catalog: { notes: spec }, rows: row(["beta"]) });
    const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
    await until(() => !alive(pid), "alpha's warm host is reaped");
    assert.equal(code(await a.request("tools/call", { name: "read_note", arguments: {} })), "TOOL_CALLER_DENIED");
    assert.equal(spawned.length, 1, "no new process after revocation");
    assert.equal(calls(), 1, "nothing was sent after revocation");
});

// ─── Startup ────────────────────────── ────────────

function writePlugin(name, mcp) {
    const dir = tmp(`ps-exact-${name}-`);
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify(mcp, null, 2));
    return dir;
}
const buildWorker = (mcp) => new PilotSwarmWorker({
    sessionStateDir: path.join(tmp("ps-exact-state-"), "session-state"), pluginDirs: [writePlugin("deploy", mcp)], workerNodeId: "test-exact",
});
const HTTP = { type: "http", url: "https://mcp.example.com/x", tools: ["*"] };

test("startup keeps the credentialTarget for the relay and strips it before the CLI", () => {
    install();
    const worker = buildWorker({ s: { ...HTTP, credentialTarget: "docs" } });
    assert.equal(worker._mcpCredentialTargets.get("s"), "docs");
    assert.equal("credentialTarget" in worker._loadedMcpServers.s, false);
    assert.equal(registry.mcpPublishedBinding("s").binding.credentialTarget, "docs");
    assert.throws(() => buildWorker({ s: { ...HTTP, credentialTarget: "Bad Target" } }), /MCP server "s".*credentialTarget/);
});

// ─── Discovery: the session's bound name, never its mode ─────────

const OWNER = { provider: "test", subject: "alice" };
const SESSIONS = {
    sa: { identity: "alpha", binding: "owner-token-broker" },
    sb: { identity: "beta", binding: "owner-token-broker" },
    sl: { identity: "alpha", binding: "legacy:owner-token-broker" },
};
function managerFixture(t) {
    install();
    const row = { runAs: "inherit", visibleTo: ["default", "alpha", "beta"] };
    const S = { type: "http", url: "https://mcp.example.com/s", tools: ["read"] };
    const BOTH = { type: "http", url: "https://mcp.example.com/both", tools: ["lookup"] };
    registry.publishMcpToolPolicy({
        rows: { s: { tools: { read: { ...row, visibleTo: ["alpha"] } } }, both: { tools: { lookup: row } } },
        catalog: { s: registry.mcpTransportBindingOf(S), both: registry.mcpTransportBindingOf(BOTH) },
    });
    const catalog = {
        getSessionIdentity: async (id) => SESSIONS[id]
            ? { mode: "user", provider: OWNER.provider, subject: OWNER.subject, rootSessionId: id, ...SESSIONS[id] } : null,
        getSession: async (id) => SESSIONS[id] ? { sessionId: id, owner: OWNER, state: "running", status: "running", isSystem: false } : null,
    };
    const home = tmp("ps-exact-home-");
    const configs = [];
    const manager = new SessionManager(undefined, null, {
        baseMcpServers: { s: S, both: BOTH },
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }) });
    const openSession = (config) => {
        configs.push(config);
        fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => openSession(c), resumeSession: async (_id, c) => openSession(c),
        deleteSession: async () => {} });
    manager.setSessionCatalog(catalog);
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

test("discovery: alpha keeps the server whose method names it; beta, on the same provider, does not see it and its calls are refused", async (t) => {
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("sa", { toolNames: [] }, { turnIndex: 0 });
    assert.deepEqual(Object.keys(configs.at(-1).mcpServers ?? {}).sort(), ["both", "s"]);
    await manager.getOrCreate("sb", { toolNames: [] }, { turnIndex: 0 });
    const beta = configs.at(-1);
    assert.deepEqual(Object.keys(beta.mcpServers ?? {}).sort(), ["both"], "beta does not see s");
    const forged = await beta.onPermissionRequest({ kind: "mcp", serverName: "s", toolName: "read" }, { sessionId: "sb" });
    assert.match(String(forged?.kind), /reject|denied/, "a forged call from beta to s is refused");
    assert.equal(await manager.mcpCallerIdentityId("sb"), "beta");
});

test("discovery: a row whose provider pin is not its identity's built-in key gets no MCP server", async (t) => {
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("sl", { toolNames: [] }, { turnIndex: 0 }).catch(() => null);
    const config = configs.at(-1);
    if (config) assert.deepEqual(Object.keys(config.mcpServers ?? {}), [], "an unresolved binding reaches no MCP server");
    assert.equal(await manager.mcpCallerIdentityId("sl"), null);
});

// ─── Eligibility and paths by exact id ───────────────────────────

test("eligibility and admitting paths check the exact identity, not a context", () => {
    install();
    registry.declareMcpToolIdentities({ s: { tools: { read: { runAs: "inherit", visibleTo: ["alpha"] } } } });
    const catalog = { s: {} };
    const flags = { canvas: true, workflows: true, facts: true, canvasKv: true, canvasApps: true, delegatedApp: true, relay: true };
    const agent = { name: "x", tools: [], mcpServers: ["s"], resolvedMcpServers: ["s"] };
    assert.equal(runAsMeEligibility(agent, { catalog, flags, identityIds: ["alpha"] }).eligible, true);
    const both = runAsMeEligibility(agent, { catalog, flags, identityIds: ["alpha", "beta"] });
    assert.equal(both.eligible, false, "a server must serve every judged identity");
    assert.equal(both.blockers[0]?.name, "s");
    const agents = [{ name: "base", base: true, mcpServers: ["s"] }];
    assert.deepEqual(runAsMeAdmittingPaths("s", catalog, agents, "alpha").paths, [{ path: "root-generic" }]);
    assert.deepEqual(runAsMeAdmittingPaths("s", catalog, agents, "beta").paths, []);
});
