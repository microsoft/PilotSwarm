/**
 * IDENT-MANIFEST step 5 (bite B8): every STDIO tools/call crosses the worker, and the identity relay honors a credential
 * request only under that call's live grant (Security F1; T5.6, T5.10-T5.12 with the Developer's T5.10 ruling).
 *
 * Real pieces: the worker-side STDIO host registry, the launcher shim, a relay-aware STDIO server process, the identity
 * relay, the registry and the evaluator. Fakes: the session lookups, the owner's send (the broker route; its lease is
 * covered by the wiring and live tests), the network edge for a custom provider's send, and the providers (counted).
 *
 * A credential target is per server binding, so every method of one STDIO host shares one runAs and one credential
 * class: a server with a target makes every call on its host credentialed (one grant per call); a server without one
 * makes every call public (no grant). "A public method on one host" (F1) is covered by the public server's host below
 * and by the TLA+ model's mixed case (docs/formal/identity-mcp).
 *
 * Run: node --test test/unit/mcp-stdio-executor.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as registry from "../../dist/identity-registry.js";
import { createStdioHostRegistry } from "../../dist/stdio-host.js";
import { createIdentityMcpRelayHost, identityMcpRelayServers } from "../../dist/identity-mcp-relay.js";
import { mcpPreCallDecision } from "../../dist/tool-identity-check.js";
import * as grants from "../../dist/mcp-call-grants.js";
import "../support/identity-token-fixture.mjs";

const grantsOf = (sessionId, server) => (grants.mcpCallGrantsForTests ?? (() => assert.fail("mcp-call-grants does not export mcpCallGrantsForTests")))()
    .filter((g) => g.sessionId === sessionId && g.server === server);
// Every test here is bounded: a host, relay or gate that cannot answer fails the test instead of holding the run open.
const BOUNDED = Object.freeze({ timeout: 60_000 });
// The credentialed cases need the identity relay. It serves an owner-only (0600) Unix socket, which Windows cannot give, so
// the relay never opens there and a credentialed server is dropped (fail closed; the Windows-only test below and
// mcp-identity-relay.test.mjs). The same platform boundary as every relay test; the public host case runs on every platform.
const SOCKET_SKIP = process.platform === "win32" ? "the relay serves owner-only Unix sockets, which Windows does not provide" : false;
const SERVER = fileURLToPath(new URL("../helpers/stdio-relay-mcp.mjs", import.meta.url));
const TOOLS = ["fetch", "slow", "stash", "replay", "cross", "nogrant", "forged"];
const TOKEN_RESOURCES = JSON.stringify({ credapi: { provider: "entra", displayName: "Cred", resource: "api://cred", hosts: ["cred.example.test"] } });

function setup(t) {
    registry.resetIdentityRegistryForTests();
    grants.resetMcpCallGrantsForTests?.();
    const asked = [];
    const provider = (id, fail = false) => ({ id: `fixture-${id}`, async getToken(resource) { asked.push([id, resource]); if (fail) throw new Error("no"); return `token-of-${id}`; } });
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true });
    registry.registerIdentity({ id: "user", label: "Me", provider: registry.ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registry.registerIdentity({ id: "robot", label: "Robot", provider: provider("robot") });
    registry.registerIdentity({ id: "broken", label: "Broken", provider: provider("broken", true) });
    registry.registerIdentity({ id: "quiet", label: "Quiet", provider: registry.ambientProvider() });
    registry.declareNoInteractionPolicy();
    registry.sealIdentityRegistry({ env: {} });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-idm-exec-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const logFile = path.join(dir, "server.log");
    const spec = (url = "https://cred.example.test/mcp", file = logFile) => ({ transport: "stdio", command: process.execPath, args: [SERVER, file],
        env: { FIXTURE_UPSTREAM_URL: url } });
    const inherit = Object.fromEntries(TOOLS.map((name) => [name, { runAs: "inherit" }]));
    registry.publishMcpToolPolicy({
        rows: { cred: { tools: inherit }, public: { tools: inherit }, offhost: { tools: inherit },
            robo: { tools: { fetch: { runAs: "robot" } } }, quiet: { tools: { fetch: { runAs: "quiet" } } }, broken: { tools: { fetch: { runAs: "broken" } } } },
        catalog: {
            cred: { ...spec(), credentialTarget: "credapi" },
            public: spec(undefined, `${logFile}.public`),
            offhost: { ...spec("https://elsewhere.example.test/mcp", `${logFile}.offhost`), credentialTarget: "credapi" },
            robo: { ...spec(undefined, `${logFile}.robo`), credentialTarget: "credapi" },
            quiet: { ...spec(undefined, `${logFile}.quiet`), credentialTarget: "credapi" },
            broken: { ...spec(undefined, `${logFile}.broken`), credentialTarget: "credapi" },
        },
    });
    const callers = { "s-user": "user", "s-default": "default" };
    const owners = { "s-user": "test\u0001alice", "s-default": "test\u0001alice" };
    const ownerSends = [];
    const providerSends = [];
    const relay = createIdentityMcpRelayHost({
        send: async (request) => {
            request.assertBeforeSend?.();
            ownerSends.push(request);
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
        },
        fetch: async (url, init) => {
            providerSends.push({ url: String(url), authorization: init?.headers?.authorization ?? null });
            return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        },
        callerIdentity: async (sessionId) => callers[sessionId] ?? null,
        sessionOwner: async (sessionId) => owners[sessionId] ?? null,
        env: { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: TOKEN_RESOURCES },
        dir: path.join(dir, "relay"), log: () => {},
    });
    const spawned = [];
    const decisions = [];
    const hosts = createStdioHostRegistry({
        callerIdentity: async (sessionId) => callers[sessionId] ?? null,
        sessionOwner: async (sessionId) => owners[sessionId] ?? null,
        dir: path.join(dir, "hosts"), killGraceMs: 300, workerEnv: { PATH: process.env.PATH },
        onSpawn: (info) => spawned.push(info), onDecision: (info) => decisions.push(info),
    });
    t.after(async () => { await hosts.closeAll(); relay.closeAll(); });
    const serverLog = (file = logFile) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const open = async (sessionId, server) => {
        const credentialed = server !== "public";
        const relayEnv = credentialed ? await relay.open({ sessionId, server, credentialTarget: "credapi" }).then(({ socketPath, ticket }) =>
            ({ PILOTSWARM_IDENTITY_RELAY_SOCKET: socketPath, PILOTSWARM_IDENTITY_RELAY_TICKET: ticket })) : {};
        const client = shim(t, hosts.issue({ sessionId, server, canonicalId: server, relayEnv }));
        await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
        client.notify("notifications/initialized");
        return client;
    };
    return { relay, hosts, asked, ownerSends, providerSends, spawned, decisions, serverLog, logFile, open, inherit };
}

function shim(t, launch) {
    const proc = spawn(launch.command, launch.args, { env: { ...process.env, ...launch.env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const waiting = new Map();
    proc.stdout.on("data", (chunk) => {
        out += chunk;
        let nl;
        while ((nl = out.indexOf("\n")) >= 0) {
            const message = JSON.parse(out.slice(0, nl)); out = out.slice(nl + 1);
            waiting.get(message.id)?.(message); waiting.delete(message.id);
        }
    });
    // A shim that exits (a host it cannot reach) answers every waiting and every later request, and its stdio pipes are
    // closed: a broken host fails the test at once and leaves no handle open.
    let exited = null;
    const shimExited = (id) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: `SHIM_EXITED: the launcher shim exited (${exited})` } });
    const closePipes = () => { for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) { try { pipe.destroy(); } catch {} } };
    proc.once("exit", (code) => {
        exited = code;
        for (const [id, resolve] of waiting) resolve(shimExited(id));
        waiting.clear();
        closePipes();
    });
    proc.stdin.on("error", () => {});
    t.after(() => { try { proc.kill(); } catch {} closePipes(); });
    let nextId = 1;
    return {
        request(method, params = {}) {
            const id = nextId++;
            if (exited !== null) return Object.assign(Promise.resolve(shimExited(id)), { id });
            const reply = new Promise((resolve) => waiting.set(id, resolve));
            proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
            return Object.assign(reply, { id });
        },
        notify(method, params = {}) { if (exited === null) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`); },
    };
}

const call = (client, name) => client.request("tools/call", { name, arguments: {} });
const answer = (reply) => String(reply.result?.content?.[0]?.text ?? JSON.stringify(reply)).split(":").slice(2).join(":");
const until = async (predicate, label, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) { if (Date.now() > deadline) assert.fail(`timed out: ${label}`); await new Promise((r) => setTimeout(r, 10)); }
};

test("T5.10(1)/T5.11: overlapping credentialed calls: one grant and one send each; another call's grant, no grant and a forged grant are refused", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "cred");
    const [slow, fetchReply] = await Promise.all([call(client, "slow"), call(client, "fetch")]);
    assert.equal(answer(slow), "200");
    assert.equal(answer(fetchReply), "200");
    const issued = grantsOf("s-user", "cred");
    assert.equal(issued.length, 2, "one grant per call");
    assert.notEqual(issued[0].grantId, issued[1].grantId);
    assert.deepEqual(issued.map((g) => g.method).sort(), ["fetch", "slow"]);
    assert.ok(issued.every((g) => !g.live), "each grant ended with its call's response");
    assert.equal(f.ownerSends.length, 2, "one send per call");
    assert.deepEqual(f.decisions.filter((d) => d.canonicalId === "cred").map((d) => [d.tool, d.ok]).sort(), [["fetch", true], ["slow", true]]);
    // While slow's grant is live: its grant named by another method, no grant and a forged grant.
    const live = call(client, "slow");
    await until(() => grantsOf("s-user", "cred").some((g) => g.method === "slow" && g.live), "slow's grant is live");
    const [cross, nogrant, forged] = await Promise.all([call(client, "cross"), call(client, "nogrant"), call(client, "forged")]);
    for (const reply of [cross, nogrant, forged]) assert.equal(answer(reply), "IDENTITY_RELAY_GRANT_INVALID", JSON.stringify(reply));
    assert.equal(answer(await live), "200");
    assert.equal(f.ownerSends.length, 3, "only the live slow call sent");
    for (const s of f.ownerSends) assert.equal(s.headers.authorization, undefined, "the process's own Authorization is dropped");
});

test("T5.10 (ruling): a completed or cancelled call's grant is refused while another call is live; revocation mid-call ends a grant", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "cred");
    // Completed: stash answers at once (its grant ends); replay names it while slow's grant is live.
    assert.equal(answer(await call(client, "stash")), "stashed");
    const live = call(client, "slow");
    await until(() => grantsOf("s-user", "cred").some((g) => g.method === "slow" && g.live), "slow's grant is live");
    assert.equal(answer(await call(client, "replay")), "IDENTITY_RELAY_GRANT_INVALID");
    assert.equal(answer(await live), "200");
    assert.equal(f.ownerSends.length, 1, "0 sends for the completed grant");
    // Cancelled: the client cancels slow while it waits; its own later relay frame is refused.
    const cancelled = call(client, "slow");
    await until(() => grantsOf("s-user", "cred").filter((g) => g.method === "slow" && g.live).length === 1, "the second slow grant is live");
    const other = call(client, "slow");
    await until(() => grantsOf("s-user", "cred").filter((g) => g.method === "slow" && g.live).length === 2, "a third slow grant is live");
    client.notify("notifications/cancelled", { requestId: cancelled.id });
    await until(() => f.serverLog().filter((e) => e.event === "call" && e.tool === "slow").length === 3, "both slow calls relayed");
    const slowCalls = f.serverLog().filter((e) => e.event === "call" && e.tool === "slow");
    assert.deepEqual(slowCalls.slice(1).map((e) => String(e.answer)).sort(), ["200", "IDENTITY_RELAY_GRANT_INVALID"], "the cancelled call's grant is refused; the live one sends");
    await other;
    assert.equal(f.ownerSends.length, 2);
    // Revocation mid-call: a policy republication ends every grant; the in-flight call's relay frame is refused.
    const revoked = call(client, "slow");
    await until(() => grantsOf("s-user", "cred").some((g) => g.method === "slow" && g.live), "a slow grant is live");
    registry.publishMcpToolPolicy({ rows: Object.fromEntries(["cred", "public", "offhost"].map((s) => [s, { tools: f.inherit }]).concat([
        ["robo", { tools: { fetch: { runAs: "robot" } } }], ["quiet", { tools: { fetch: { runAs: "quiet" } } }], ["broken", { tools: { fetch: { runAs: "broken" } } }]])) });
    assert.equal(grantsOf("s-user", "cred").filter((g) => g.live).length, 0, "revocation ended the grant");
    await revoked;
    await until(() => f.serverLog().filter((e) => e.event === "call" && e.tool === "slow").length === 4, "the revoked call relayed");
    assert.equal(f.serverLog().filter((e) => e.event === "call" && e.tool === "slow").at(-1).answer, "IDENTITY_RELAY_GRANT_INVALID");
    assert.equal(f.ownerSends.length, 2, "no send after revocation");
});

test("T5.12: two concurrent first calls on a cold host: one spawn, two grants, two results by JSON-RPC id, one send each", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "cred");
    assert.equal(f.spawned.length, 0);
    const a = call(client, "fetch");
    const b = call(client, "fetch");
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.id, a.id);
    assert.equal(rb.id, b.id);
    assert.equal(answer(ra), "200");
    assert.equal(answer(rb), "200");
    assert.equal(f.spawned.length, 1);
    assert.equal(grantsOf("s-user", "cred").length, 2);
    assert.equal(f.ownerSends.length, 2);
});

test("T5.6: the relay uses only Y's route: a custom Y's own provider; no route, a failing provider or an unapproved host send nothing", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const robo = await f.open("s-default", "robo");
    assert.equal(answer(await call(robo, "fetch")), "200");
    assert.deepEqual(f.asked, [["robot", "api://cred"]], "only robot's provider was asked");
    assert.deepEqual(f.providerSends.map((s) => s.authorization), ["Bearer token-of-robot"]);
    assert.equal(f.ownerSends.length, 0, "never the caller's or the owner's route");
    for (const [server, code] of [["quiet", "IDENTITY_RELAY_EXECUTOR_UNAVAILABLE"], ["broken", "IDENTITY_RELAY_EXECUTOR_UNAVAILABLE"], ["offhost", "IDENTITY_RELAY_HOST_REFUSED"]]) {
        const client = await f.open(server === "offhost" ? "s-user" : "s-default", server);
        assert.equal(answer(await call(client, "fetch")), code, server);
    }
    assert.equal(f.providerSends.length, 1, "nothing more was sent");
    assert.equal(f.ownerSends.length, 0);
    assert.deepEqual(f.asked.map(([id]) => id), ["robot", "broken"], "no other identity's provider was asked");
});

test("T5.10(2) (ruling): a public server's host: overlapping calls, 0 grants, no relay, every credential request refused, 0 credential use", BOUNDED, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "public");
    const [slow, fetchReply] = await Promise.all([call(client, "slow"), call(client, "fetch")]);
    for (const reply of [slow, fetchReply]) assert.match(answer(reply), /^relay-error/, JSON.stringify(reply));
    assert.equal(grantsOf("s-user", "public").length, 0, "no grant for a public call");
    assert.equal(f.serverLog(`${f.logFile}.public`).find((e) => e.event === "start").relay, false, "the public host holds no relay socket");
    assert.equal(f.ownerSends.length + f.providerSends.length + f.asked.length, 0, "0 credential use");
});

// Windows: the relay does not open, so a credentialed STDIO server (credentialTarget set) is dropped before the CLI gets it:
// a call to it is refused, nothing is sent with any credential and no credentialed host starts (fail closed).
test("on Windows a credentialed STDIO executor call is refused: the relay does not open, 0 sends, no credentialed host", { ...BOUNDED, skip: process.platform !== "win32" && "Windows only" }, async (t) => {
    const f = setup(t);
    await assert.rejects(f.relay.open({ sessionId: "s-user", server: "cred", credentialTarget: "credapi" }), "the relay does not open");
    const definitions = { cred: { type: "stdio", command: process.execPath, args: [SERVER], tools: ["fetch"] } };
    const offered = await identityMcpRelayServers(definitions, "s-user", new Map([["cred", "credapi"]]), f.relay, () => {});
    assert.deepEqual(Object.keys(offered), [], "the credentialed server is not offered without its relay");
    const decision = mcpPreCallDecision({ serverName: "cred", toolName: "fetch", callerIdentityId: "user",
        mcpServers: new Map(Object.keys(offered).map((name) => [name, name])) });
    assert.equal(decision.ok, false, "a call to it is refused");
    assert.equal(decision.code, "MCP_TOOL_UNDECLARED");
    assert.equal(f.hosts.hosts().length, 0, "no host was claimed");
    assert.equal(f.spawned.length, 0, "no credentialed host started");
    assert.deepEqual(f.ownerSends, [], "nothing sent as the owner");
    assert.deepEqual(f.providerSends, [], "nothing sent with a provider token");
    assert.deepEqual(grantsOf("s-user", "cred"), [], "no grant was issued");
});
