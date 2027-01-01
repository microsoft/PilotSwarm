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
import { fileURLToPath } from "node:url";
import * as registry from "../../dist/identity-registry.js";
import { createStdioHostRegistry } from "../../dist/stdio-host.js";
import { createIdentityMcpRelayHost, identityMcpRelayServers } from "../../dist/identity-mcp-relay.js";
import { mcpPreCallDecision } from "../../dist/tool-identity-check.js";
import * as grants from "../../dist/mcp-call-grants.js";
import "../support/identity-token-fixture.mjs";
import { shimClient } from "../helpers/stdio-shim-client.mjs";

const grantsOf = (sessionId, server) => (grants.mcpCallGrantsForTests ?? (() => assert.fail("mcp-call-grants does not export mcpCallGrantsForTests")))()
    .filter((g) => g.sessionId === sessionId && g.server === server);
// Every test here is bounded: a host, relay or gate that cannot answer fails the test instead of holding the run open.
const BOUNDED = Object.freeze({ timeout: 60_000 });
// The credentialed cases need the identity relay. It serves an owner-only (0600) Unix socket, which Windows cannot give, so
// the relay never opens there and a credentialed server is dropped (fail closed; the Windows-only test below and
// mcp-identity-relay.test.mjs). The same platform boundary as every relay test; the public host case runs on every platform.
const SOCKET_SKIP = process.platform === "win32" ? "the relay serves owner-only Unix sockets, which Windows does not provide" : false;
const SERVER = fileURLToPath(new URL("../helpers/stdio-relay-mcp.mjs", import.meta.url));
const TOOLS = ["fetch", "slow", "slow2", "stash", "replay", "cross", "nogrant", "forged", "echo", "echo_slow"];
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
    // The owner's route as the user fetch runs it: the credential lookup (counted, by the request's marker), the approval
    // wait (`ownerHold`, when a test sets one), assertBeforeSend as the last step, then one send whose answer names the
    // request's marker.
    const ownerLookups = [];
    const owner = { hold: null };
    const markerOf = (request) => request.url?.searchParams?.get("m") ?? null;
    const relay = createIdentityMcpRelayHost({
        send: async (request) => {
            ownerLookups.push(markerOf(request));
            if (owner.hold) await owner.hold;
            request.assertBeforeSend?.();
            ownerSends.push(request);
            return new Response(JSON.stringify({ ok: true, marker: `resp-${markerOf(request)}` }), { status: 200, headers: { "content-type": "application/json" } });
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
        renewRelayTicket: (request) => relay.renewTicket(request),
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
    return { relay, hosts, asked, ownerSends, ownerLookups, owner, providerSends, spawned, decisions, serverLog, logFile, open, inherit };
}

const shim = (t, launch) => shimClient(t, launch);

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

test("a process that starts after the issued ticket is gone, or starts again, gets a new relay ticket", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const { socketPath, ticket } = await f.relay.open({ sessionId: "s-user", server: "cred", credentialTarget: "credapi" });
    const client = shim(t, f.hosts.issue({ sessionId: "s-user", server: "cred", canonicalId: "cred",
        relayEnv: { PILOTSWARM_IDENTITY_RELAY_SOCKET: socketPath, PILOTSWARM_IDENTITY_RELAY_TICKET: `${ticket}-gone` } }));
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    client.notify("notifications/initialized");
    await call(client, "fetch");
    assert.equal(f.ownerSends.length, 1);
    process.kill(f.spawned[0].pid, "SIGKILL");
    await until(() => { try { process.kill(f.spawned[0].pid, 0); return false; } catch { return true; } }, "the first process is gone");
    await call(client, "fetch");
    assert.equal(f.spawned.length, 2);
    assert.equal(f.ownerSends.length, 2);
    assert.equal(f.relay.renewTicket({ sessionId: "s-user", server: "cred", socketPath: "/another.sock" }), null);
    assert.equal(f.relay.renewTicket({ sessionId: "s-default", server: "cred", socketPath }), null);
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

// Correlated (Security review of 20a304c4a, finding 1): each call carries its own marker, so every decision, grant,
// credential lookup, send and result is tied to its own request.
const marked = (client, name, marker) => client.request("tools/call", { name, arguments: { marker } });
const resultOf = (reply) => JSON.parse(reply.result?.content?.[1]?.text ?? "null");
const callsOf = (f, marker, file) => f.serverLog(file).filter((e) => e.event === "call" && e.marker === marker);
const grantById = (id) => grants.mcpCallGrantsForTests().find((g) => g.grantId === id);
const sendsOf = (f, marker) => f.ownerSends.filter((s) => s.url.searchParams.get("m") === marker);
const lookupsOf = (f, marker) => f.ownerLookups.filter((m) => m === marker).length;
const decisionsOf = (f, server, tool) => f.decisions.filter((d) => d.canonicalId === server && d.tool === tool);
const ownerAnswer = (marker) => JSON.stringify({ ok: true, marker: `resp-${marker}` });

function assertOwnCall(f, reply, tool, marker) {
    assert.equal(answer(reply), "200", `${marker}: ${JSON.stringify(reply)}`);
    assert.deepEqual(resultOf(reply), { marker, status: 200, response: ownerAnswer(marker) }, `${marker}: its own answer`);
    const entries = callsOf(f, marker);
    assert.equal(entries.length, 1, `${marker}: one relay request`);
    assert.equal(entries[0].tool, tool);
    const grant = grantById(entries[0].grant);
    assert.ok(grant, `${marker}: its grant was issued by the worker`);
    assert.deepEqual([grant.method, grant.executor, grant.live, grant.endedBy], [tool, "user", false, "completed"], `${marker}: its own grant`);
    assert.equal(lookupsOf(f, marker), 1, `${marker}: one credential lookup`);
    const sends = sendsOf(f, marker);
    assert.equal(sends.length, 1, `${marker}: one send`);
    const body = JSON.parse(sends[0].body);
    assert.deepEqual([body.params.name, body.params.arguments.marker], [tool, marker], `${marker}: the send carries its own request`);
    assert.equal(sends[0].headers.authorization, undefined, `${marker}: the process's own Authorization is dropped`);
    assert.deepEqual(decisionsOf(f, "cred", tool).map((d) => [d.ok, d.executor]), [[true, "user"]], `${marker}: one worker decision`);
    return grant;
}

test("T5.10(1) correlated: two overlapping credentialed calls each get their own decision, grant, lookup, send and result", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "cred");
    const a = marked(client, "slow", "mark-a");
    await until(() => grantsOf("s-user", "cred").some((g) => g.method === "slow" && g.live), "a's grant is live");
    const rb = await marked(client, "fetch", "mark-b");
    assert.equal(grantsOf("s-user", "cred").find((g) => g.method === "slow").live, true, "a was still in flight when b completed");
    const ra = await a;
    const ga = assertOwnCall(f, ra, "slow", "mark-a");
    const gb = assertOwnCall(f, rb, "fetch", "mark-b");
    assert.notEqual(ga.grantId, gb.grantId);
    assert.equal(f.ownerLookups.length, 2, "two lookups in all");
    assert.equal(f.ownerSends.length, 2, "two sends in all");
});

test("T5.10 (ruling) correlated: of two overlapping calls the cancelled one alone is refused, with no lookup or send; its sibling succeeds", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "cred");
    const cancelled = marked(client, "slow", "mark-c");
    const sibling = marked(client, "slow2", "mark-d");
    await until(() => ["slow", "slow2"].every((m) => grantsOf("s-user", "cred").some((g) => g.method === m && g.live)), "both grants are live");
    client.notify("notifications/cancelled", { requestId: cancelled.id });
    const rd = await sibling;
    await until(() => callsOf(f, "mark-c").length === 1, "the cancelled call's relay request was answered");
    const [c] = callsOf(f, "mark-c");
    assert.equal(c.answer, "IDENTITY_RELAY_GRANT_INVALID", "the cancelled call is refused");
    assert.equal(grantById(c.grant).endedBy, "cancelled", "by its cancelled grant");
    assert.equal(lookupsOf(f, "mark-c"), 0, "no credential lookup for the cancelled call");
    assert.equal(sendsOf(f, "mark-c").length, 0, "no send for the cancelled call");
    assert.deepEqual(decisionsOf(f, "cred", "slow").map((d) => d.ok), [true], "the cancelled call was decided once");
    assertOwnCall(f, rd, "slow2", "mark-d");
    assert.equal(f.ownerLookups.length, 1);
    assert.equal(f.ownerSends.length, 1, "only the sibling sent");
});

test("T5.10(2) correlated: two overlapping public calls each return their own local result with one worker decision each; 0 grants, 0 credential use", { ...BOUNDED }, async (t) => {
    const f = setup(t);
    const client = await f.open("s-user", "public");
    const p = marked(client, "echo_slow", "mark-p");
    await until(() => decisionsOf(f, "public", "echo_slow").length === 1, "p was decided and written");
    const rq = await marked(client, "echo", "mark-q");
    assert.equal(callsOf(f, "mark-p", `${f.logFile}.public`).length, 0, "p was still in flight when q completed");
    const rp = await p;
    for (const [reply, tool, marker] of [[rp, "echo_slow", "mark-p"], [rq, "echo", "mark-q"]]) {
        assert.match(String(reply.result?.content?.[0]?.text), new RegExp(`^${tool}:\\d+:local$`), JSON.stringify(reply));
        assert.deepEqual(resultOf(reply), { marker, status: "local", response: `local-${marker}` }, `${marker}: its own local result`);
        const entries = callsOf(f, marker, `${f.logFile}.public`);
        assert.equal(entries.length, 1, `${marker}: the process ran it once`);
        assert.equal(entries[0].grant, null, `${marker}: the call carried no grant`);
        assert.deepEqual(decisionsOf(f, "public", tool).map((d) => [d.ok, d.executor]), [[true, "user"]], `${marker}: one worker decision`);
    }
    assert.equal(grantsOf("s-user", "public").length, 0, "no grant for a public call");
    assert.equal(f.serverLog(`${f.logFile}.public`).find((e) => e.event === "start").relay, false, "the public host holds no relay socket");
    assert.equal(f.ownerLookups.length + f.ownerSends.length + f.providerSends.length + f.asked.length, 0, "0 credential use");
});

// Security review of 20a304c4a, finding 2: pending work across a policy change. Neither the STDIO host, the relay nor the
// owner's route retries a request (one relay frame is at most one send; the user fetch sends at most once): the refused
// request is never sent later, under the old or the new executor, even once the old rows return. A fresh call is a new
// decision (the next test).
const rowsWith = (f, credTools) => ({ cred: { tools: credTools }, public: { tools: f.inherit }, offhost: { tools: f.inherit },
    robo: { tools: { fetch: { runAs: "robot" } } }, quiet: { tools: { fetch: { runAs: "quiet" } } }, broken: { tools: { fetch: { runAs: "broken" } } } });
const CHANGES = [
    ["caller removed", () => Object.fromEntries(TOOLS.map((name) => [name, { runAs: "inherit", visibleTo: ["default"] }]))],
    ["executor changed", () => Object.fromEntries(TOOLS.map((name) => [name, { runAs: "robot" }]))],
];

test("T4.8/T5.13 pending credential wait across a policy change: 0 stale sends, no identity switch, no internal retry", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    for (const [label, credTools] of CHANGES) {
        const f = setup(t);
        const client = await f.open("s-user", "cred");
        const marker = `mark-${label.replace(/ /g, "-")}`;
        let release;
        f.owner.hold = new Promise((resolve) => { release = resolve; });
        const pending = marked(client, "fetch", marker);
        await until(() => lookupsOf(f, marker) === 1, `${label}: the request waits after its credential lookup`);
        registry.publishMcpToolPolicy({ rows: rowsWith(f, credTools()) });
        release();
        const reply = await pending;
        assert.notEqual(answer(reply), "200", `${label}: the pending request was not completed: ${JSON.stringify(reply)}`);
        assert.match(JSON.stringify(reply), /MCP_DISPATCH_STALE|IDENTITY_RELAY_GRANT_INVALID/, `${label}: refused with a typed code`);
        // No internal retry: the old rows come back and the request has every chance to be sent again.
        f.owner.hold = null;
        registry.publishMcpToolPolicy({ rows: rowsWith(f, f.inherit) });
        await new Promise((resolve) => setTimeout(resolve, 800));
        assert.equal(sendsOf(f, marker).length, 0, `${label}: 0 stale sends`);
        assert.equal(f.ownerSends.length, 0, `${label}: nothing sent as the owner`);
        assert.equal(lookupsOf(f, marker), 1, `${label}: its one lookup, never repeated`);
        assert.deepEqual([f.asked, f.providerSends], [[], []], `${label}: no other executor's credential, no identity switch`);
        assert.ok(callsOf(f, marker).every((e) => e.answer !== 200), `${label}: no relay request of it was answered 200`);
        assert.ok(callsOf(f, marker).length <= 1, `${label}: the process sent it at most once`);
    }
});

test("T4.8/T5.13 a fresh call after the change is a new decision on the new rows (not a retry)", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    for (const [label, credTools] of CHANGES) {
        const f = setup(t);
        assertOwnCall(f, await marked(await f.open("s-user", "cred"), "fetch", "mark-before"), "fetch", "mark-before");
        registry.publishMcpToolPolicy({ rows: rowsWith(f, credTools()) });
        // The rebound host's next process would present the session's spent relay ticket (refused, fail closed), so the
        // fresh call comes from a new binding of the session, as the next turn's create or resume makes one.
        await f.hosts.closeSession("s-user");
        f.relay.closeSession("s-user");
        const fresh = await marked(await f.open("s-user", "cred"), "fetch", "mark-fresh");
        if (label === "caller removed") {
            assert.equal(fresh.error?.data?.code ?? String(fresh.error?.message).split(":")[0], "TOOL_CALLER_DENIED", JSON.stringify(fresh));
            assert.deepEqual([lookupsOf(f, "mark-fresh"), f.asked.length, f.providerSends.length], [0, 0, 0]);
        } else {
            assert.equal(answer(fresh), "200", JSON.stringify(fresh));
            assert.deepEqual(f.asked, [["robot", "api://cred"]], "the fresh call runs as the new executor");
            assert.deepEqual(f.providerSends.map((s) => s.authorization), ["Bearer token-of-robot"]);
            assert.equal(lookupsOf(f, "mark-fresh"), 0, "not the owner's route");
        }
        assert.equal(f.ownerSends.length, 1, `${label}: only the call before the change was sent as the owner`);
    }
});

// Windows: the relay does not open, so a credentialed STDIO server (credentialTarget set) is dropped before the CLI gets it:
// a call to it is refused, nothing is sent with any credential and no credentialed host starts (fail closed). Pre-call
// coverage only (the offer and the pre-call evaluator): the refusal through the worker's own dispatch entry, with an
// attempted call counted end to end, is mcp-relay-unavailable-dispatch.test.mjs.
test("on Windows a credentialed STDIO executor call is refused: the relay does not open, 0 sends, no credentialed host (pre-call coverage)", { ...BOUNDED, skip: process.platform !== "win32" && "Windows only" }, async (t) => {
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
