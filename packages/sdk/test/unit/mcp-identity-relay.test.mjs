/**
 * The identity MCP relay: a "me" MCP server reaches its service as the session's owner.
 *
 * The worker opens one Unix socket per session and server in a 0700 directory and gives the server's process the
 * socket path and a single-use ticket, never a token. The first frame must present the ticket. Each request goes
 * through the session's user fetch (owner token, audit row) and only to a host the credential target names. A
 * cluster session's servers are unchanged. Synthetic values only.
 *
 * Run: node --test test/unit/mcp-identity-relay.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, storedBearerCredential } from "../support/identity-token-fixture.mjs";
import * as resources from "../../dist/identity-token-resources.js";
import * as mcpLoader from "../../dist/mcp-loader.js";
import { identityRegistry } from "../../dist/identity-registry.js";
import { declareRunAsMeToolAccess, useRunAsMeRegistry, publishTestMcpCatalog } from "../helpers/identity-registry.mjs";
import { cliMcpView } from "../helpers/mcp-launch.mjs";
import { withGrant } from "../helpers/mcp-grants.mjs";

useRunAsMeRegistry();

const loadRelay = () => import("../../dist/identity-mcp-relay.js");
const RELAY_DROPPED_LINE = "[identity] an MCP server was dropped: its credential relay did not open.";
const loadAudit = () => import("../../dist/identity-tool-audit.js");
const loadTool = () => import("../../dist/identity-user-fetch.js");

const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJyZWxheSJ9.CANARY-relay-canary-sig";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ROOT = "root-relay";
const MCP_URL = `https://${FIXTURE_RESOURCE_HOST}/mcp`;

const tokenResources = (extra = {}) => JSON.stringify({
    [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE, hosts: [FIXTURE_RESOURCE_HOST] },
    nohosts: { provider: "entra", displayName: "No Hosts", resource: "api://no-hosts" },
    ...extra,
});
const baseEnv = () => ({
    ...fixtureKeyProviderEnv(),
    PILOTSWARM_IDENTITY_SESSIONS: "1",
    PILOTSWARM_IDENTITY_TOOL_AUDIT: "on",
    PILOTSWARM_IDENTITY_TOKEN_RESOURCES: tokenResources(),
});

async function warmTokens() {
    const tokens = new Map();
    const k = (root, resource, owner) => JSON.stringify([root, resource, owner.provider, owner.subject]);
    const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
        purpose: "cache", rootSessionId: ROOT, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, CANARY, storedBearerCredential(FIXTURE_RESOURCE_KEY, tokenResources()));
    tokens.set(k(ROOT, FIXTURE_RESOURCE_KEY, OWNER), { envelope, expiresAt: Date.now() + 3_600_000 });
    return {
        async getStoredToken(root, resource, owner) { const row = tokens.get(k(root, resource, owner)); return row ? { ...row, generation: 0, ownerGeneration: 0 } : null; },
        async isCurrent({ generation, ownerGeneration }) { return generation === 0 && ownerGeneration === 0; },
        async putStoredToken() { return true; },
        async revokeStoredToken() { return false; },
        async evictStoredToken() { return false; },
        async createRequest() { return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
    };
}

/** The real delegation with fakes: the service answers like an MCP server and records what it got. */
async function wire(t, { tokensOverride = null, envExtra = {} } = {}) {
    const relayModule = await loadRelay();
    const audit = await loadAudit();
    const tool = await loadTool();
    const auditStore = audit.createMemoryIdentityToolCallStore();
    const tokens = tokensOverride ?? await warmTokens();
    const catalog = {
        identityTokenStore: () => tokens,
        recordEvents: async () => {},
        getSessionIdentity: async (sessionId) => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, sessionId, identity: "user", binding: "owner-token-broker" }),
        identityToolCallStore: () => auditStore,
    };
    const env = { ...baseEnv(), ...envExtra };
    const sent = [];
    const fetch = async (input, init) => {
        const url = String(typeof input === "string" ? input : input?.url ?? input);
        const headers = new Headers(init?.headers ?? input?.headers);
        sent.push({ url, method: init?.method ?? "GET", authorization: headers.get("authorization"), body: init?.body });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "get_incident" }] } }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "mcp-s-1" } });
    };
    const delegation = tool.createIdentityUserDelegation({ catalog, env, fetch, log: () => {} });
    assert.ok(delegation, "the delegation is on");
    const logs = [];
    const relay = relayModule.createIdentityMcpRelayHost({ delegation, env, log: (m) => logs.push(m) });
    t.after(() => { relay.closeAll(); fs.rmSync(relay.dir, { recursive: true, force: true }); });
    return { relayModule, relay, auditStore, sent, logs };
}

/** A line-framed client: send(frame) answers with the next frame. */
async function connect(socketPath) {
    const socket = net.createConnection(socketPath);
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.setEncoding("utf8");
    let buffer = "";
    const waiting = [];
    const frames = [];
    let closed = false;
    const flush = () => { while (waiting.length && (frames.length || closed)) waiting.shift()(frames.shift() ?? null); };
    socket.on("data", (chunk) => {
        buffer += chunk;
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) { frames.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
        flush();
    });
    socket.on("close", () => { closed = true; flush(); });
    socket.on("error", () => {});
    const next = () => new Promise((resolve) => { waiting.push(resolve); flush(); });
    return {
        socket,
        send: (frame) => { socket.write(`${JSON.stringify(frame)}\n`); return next(); },
        sendRaw: (line) => { socket.write(line); return next(); },
        next,
        close: () => socket.destroy(),
    };
}

const request = (id, url = MCP_URL, binding = { sessionId: "s1", server: "icm-ro" }) => withGrant({
    id, method: "POST", url,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer injected" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
}, binding);

test("a credential target names its hosts; a bad host list is refused", () => {
    const parsed = resources.resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: tokenResources() });
    assert.deepEqual([...resources.getIdentityTokenResource(parsed, FIXTURE_RESOURCE_KEY).hosts], [FIXTURE_RESOURCE_HOST]);
    for (const hosts of [["https://api.example.test"], ["API.example.test"], ["*.example.test"], "api.example.test", [""]]) {
        assert.throws(() => resources.resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: tokenResources({
            bad: { provider: "entra", displayName: "Bad", resource: "api://bad", hosts },
        }) }), (e) => e.code === "IDENTITY_TOKEN_RESOURCE_INVALID", JSON.stringify(hosts));
    }
});

test("credentialTarget needs a valid name and the me context", () => {
    // The relay serves an identity whose provider is not ambient ("user" here), as the worker judges it.
    const relayable = (id) => { const identity = identityRegistry().get(id); return Boolean(identity) && identity.providerKind !== "ambient"; };
    assert.equal(mcpLoader.mcpCredentialTarget("s", { credentialTarget: "icm" }, new Set(["default", "user"]), relayable), "icm");
    assert.equal(mcpLoader.mcpCredentialTarget("s", {}, new Set(["default"]), relayable), undefined);
    assert.throws(() => mcpLoader.mcpCredentialTarget("s", { credentialTarget: "icm" }, new Set(["default"]), relayable), /credentialTarget/);
    assert.throws(() => mcpLoader.mcpCredentialTarget("s", { credentialTarget: "Bad Name" }, new Set(["user"]), relayable), /credentialTarget/);
});

// The relay serves an owner-only (0600) Unix socket in a 0700 folder. Windows cannot give a socket those
// permissions, so the relay never opens there and a Run-as-me credential server is dropped (tested below).
const SOCKET_SKIP = process.platform === "win32" ? "the relay serves owner-only Unix sockets, which Windows does not provide" : false;

test("on Windows the relay does not open, and a Run-as-me credential server is dropped (fail closed)", { skip: process.platform !== "win32" && "Windows only" }, async (t) => {
    const { relayModule, relay } = await wire(t);
    await assert.rejects(relay.open({ sessionId: "s1", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY }));
    const servers = { icm: { type: "stdio", command: "node", args: ["./proxy.mjs"], tools: ["get_incident"] } };
    const out = await relayModule.identityMcpRelayServers(servers, "s1", new Map([["icm", FIXTURE_RESOURCE_KEY]]), relay, () => {});
    assert.deepEqual(Object.keys(out), [], "the credential server is not started without its relay");
});

test("the socket directory is 0700 and the socket 0600", { skip: SOCKET_SKIP }, async (t) => {
    const { relay } = await wire(t);
    assert.equal(fs.statSync(relay.dir).mode & 0o777, 0o700);
    const { socketPath, ticket } = await relay.open({ sessionId: "s1", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY });
    assert.equal(path.dirname(socketPath), relay.dir);
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    assert.match(ticket, /^[A-Za-z0-9_-]{40,}$/);
});

test("a ticket admits one connection; a wrong or missing ticket is refused", { skip: SOCKET_SKIP }, async (t) => {
    const { relay, sent, logs } = await wire(t);
    const { socketPath, ticket } = await relay.open({ sessionId: "s1", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY });

    for (const first of [{}, { ticket: "x".repeat(ticket.length) }, { id: 1, method: "GET", url: MCP_URL }]) {
        const c = await connect(socketPath);
        const answer = await c.send(first);
        assert.equal(answer?.error?.code, "IDENTITY_RELAY_TICKET_REFUSED", JSON.stringify(first));
        assert.equal(await c.next(), null, "the connection is closed");
    }
    const first = await connect(socketPath);
    assert.deepEqual(await first.send({ ticket }), { ok: true });
    const again = await connect(socketPath);
    assert.equal((await again.send({ ticket }))?.error?.code, "IDENTITY_RELAY_TICKET_REFUSED", "a used ticket is refused");
    first.close();
    assert.equal(sent.length, 0, "nothing was sent");
    assert.ok(logs.every((m) => !m.includes(ticket)), "no log holds the ticket");
});

test("a request goes out as the owner, with an audit row, and only to a listed host", { skip: SOCKET_SKIP }, async (t) => {
    const { relay, sent, auditStore } = await wire(t);
    const { socketPath, ticket } = await relay.open({ sessionId: "s1", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY });
    const c = await connect(socketPath);
    assert.deepEqual(await c.send({ ticket }), { ok: true });

    const answer = await c.send(request(7));
    assert.equal(answer.id, 7);
    assert.equal(answer.status, 200, JSON.stringify(answer));
    assert.equal(answer.headers["mcp-session-id"], "mcp-s-1");
    assert.match(answer.body, /get_incident/);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, MCP_URL);
    assert.equal(sent[0].authorization, `Bearer ${CANARY}`, "the owner's token, not the caller's header");
    assert.ok(!JSON.stringify(answer).includes(CANARY), "the token never reaches the server process");

    const rows = auditStore.calls ?? auditStore.rows ?? [];
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].tool, "mcp.icm-ro");
    assert.ok(!JSON.stringify(rows).includes(CANARY));

    for (const url of ["https://evil.example.test/mcp", `http://${FIXTURE_RESOURCE_HOST}/mcp`]) {
        const refused = await c.send(request(8, url));
        assert.equal(refused.id, 8);
        assert.equal(refused.error?.code, "IDENTITY_RELAY_HOST_REFUSED", url);
    }
    assert.equal(sent.length, 1, "nothing was sent to a host outside the list");
    c.close();
});

test("a target without hosts does not open; closeSession removes the socket", { skip: SOCKET_SKIP }, async (t) => {
    const { relay } = await wire(t);
    await assert.rejects(relay.open({ sessionId: "s1", server: "x", credentialTarget: "nohosts" }), (e) => e.code === "IDENTITY_RELAY_TARGET_INVALID");
    const { socketPath } = await relay.open({ sessionId: "s2", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY });
    relay.closeSession("s2");
    assert.equal(fs.existsSync(socketPath), false);
});

test("a me session's credential server gets the socket and a ticket; a plain server and a cluster copy are unchanged", { skip: SOCKET_SKIP }, async (t) => {
    const { relayModule, relay } = await wire(t);
    const servers = {
        icm: { type: "stdio", command: "node", args: ["./proxy.mjs"], env: { KEEP: "1" }, tools: ["get_incident"] },
        wiki: { type: "http", url: "https://mcp.example.com/wiki", tools: ["*"] },
    };
    const frozen = JSON.stringify(servers);
    const out = await relayModule.identityMcpRelayServers(servers, "s3", new Map([["icm", FIXTURE_RESOURCE_KEY]]), relay);
    assert.equal(JSON.stringify(servers), frozen, "the input is not changed");
    assert.deepEqual(out.wiki, servers.wiki);
    assert.deepEqual(out.icm.args, ["./proxy.mjs"], "no ticket or token in args");
    assert.equal(out.icm.env.KEEP, "1");
    assert.equal(path.dirname(out.icm.env[relayModule.IDENTITY_MCP_RELAY_SOCKET_ENV]), relay.dir);
    assert.match(out.icm.env[relayModule.IDENTITY_MCP_RELAY_TICKET_ENV], /^[A-Za-z0-9_-]{40,}$/);

    const logged = [];
    const dropped = await relayModule.identityMcpRelayServers(servers, "s4", new Map([["icm", "nohosts"]]), relay, (...args) => logged.push(args));
    assert.deepEqual(Object.keys(dropped), ["wiki"], "a server the relay cannot open is dropped");
    assert.deepEqual(logged, [[RELAY_DROPPED_LINE]], "only the fixed line: no server name, credential target, code or message");
});

// The runtime waits for a server's tools/list up to its MCP timeout before turn 1. The relay may wait for the owner's
// sign-in for most of that time, never past it, so a late answer still marks the session for the next-turn reconnect.
test("a relayed server waits for sign-in up to 15 s less than its MCP timeout, at most 45 s; without a timeout it does not wait", async () => {
    const { identityMcpRelayServers, identityMcpRelayApprovalWaitMs } = await loadRelay();
    assert.equal(identityMcpRelayApprovalWaitMs(60_000), 45_000);
    assert.equal(identityMcpRelayApprovalWaitMs(600_000), 45_000);
    assert.equal(identityMcpRelayApprovalWaitMs(30_000), 15_000);
    for (const none of [undefined, null, 10_000, 15_000, -1, Number.NaN, "60000"]) assert.equal(identityMcpRelayApprovalWaitMs(none), 0, String(none));
    const opened = [];
    const relay = { dir: "/x", open: async (o) => { opened.push(o); return { socketPath: "/x/r.sock", ticket: "t".repeat(43) }; }, closeSession() {}, closeAll() {} };
    await identityMcpRelayServers({ a: { command: "node", timeout: 60_000 }, b: { command: "node" } }, "s5", new Map([["a", "ta"], ["b", "tb"]]), relay);
    assert.deepEqual(opened, [
        { sessionId: "s5", server: "a", credentialTarget: "ta", approvalWaitMs: 45_000 },
        { sessionId: "s5", server: "b", credentialTarget: "tb", approvalWaitMs: 0 },
    ]);
});

test("the relay gives each request a sign-in deadline counted from its arrival", { skip: SOCKET_SKIP }, async (t) => {
    const { createIdentityMcpRelayHost } = await loadRelay();
    const got = [];
    let clock = 1_000_000;
    const relay = createIdentityMcpRelayHost({
        env: baseEnv(), log: () => {}, now: () => clock,
        send: async (r) => { got.push(r.approvalUntil); clock += 5_000; return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); },
    });
    t.after(() => { relay.closeAll(); fs.rmSync(relay.dir, { recursive: true, force: true }); });
    for (const [session, wait] of [["s6", 45_000], ["s7", undefined]]) {
        const { socketPath, ticket } = await relay.open({ sessionId: session, server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY, approvalWaitMs: wait });
        const c = await connect(socketPath);
        await c.send({ ticket });
        assert.equal((await c.send(request(1, MCP_URL, { sessionId: session, server: "icm-ro" }))).status, 200);
        c.close();
    }
    assert.deepEqual(got, [1_000_000 + 45_000, undefined]);
});

test("a client that disconnects ends the wait for the owner's sign-in", { skip: SOCKET_SKIP }, async (t) => {
    const { createIdentityMcpRelayHost } = await loadRelay();
    let waiting;
    const started = new Promise((resolve) => { waiting = resolve; });
    let ended;
    const over = new Promise((resolve) => { ended = resolve; });
    const relay = createIdentityMcpRelayHost({
        env: baseEnv(), log: () => {},
        send: ({ signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => { ended(); reject(new Error("client gone")); });
            waiting();
        }),
    });
    t.after(() => { relay.closeAll(); fs.rmSync(relay.dir, { recursive: true, force: true }); });
    const { socketPath, ticket } = await relay.open({ sessionId: "s8", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY });
    const c = await connect(socketPath);
    await c.send({ ticket });
    void c.send(request(1, MCP_URL, { sessionId: "s8", server: "icm-ro" }));
    await started;
    c.close();
    await over;
});

// ─── Sessions ────────────────────────────────────────────────────

const { SessionManager } = await import("../../dist/session-manager.js");
const ROWS = { "id-root": "user", "m-root": "default" };
const CRED = { type: "stdio", command: "node", args: ["./proxy.mjs"], tools: ["get_incident"] };

function managerFixture(t, relay) {
    declareRunAsMeToolAccess({ mcpServers: { cred: ["get_incident"] } });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-home-"));
    const configs = [];
    const opened = [];
    const fakeRelay = relay ?? {
        dir: home,
        open: async (o) => { opened.push(o); return { socketPath: path.join(home, "r.sock"), ticket: `t${opened.length}`.padEnd(43, "x") }; },
        closeSession: (id) => opened.push({ closed: id }),
        closeAll: () => {},
    };
    publishTestMcpCatalog({ cred: CRED }, { cred: "example-api" });
    const manager = new SessionManager(undefined, null, {
        baseMcpServers: { cred: CRED },
        mcpIdentityContexts: new Map([["cred", new Set(["default", "user"])]]),
        mcpCredentialTargets: new Map([["cred", "example-api"]]),
        identityMcpRelay: () => fakeRelay,
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    const open = (config) => {
        // What each CLI server stands for (a STDIO server reaches the CLI as the host shim with a ticket).
        configs.push({ ...config, ...(config.mcpServers ? { mcpServers: cliMcpView(manager, config.mcpServers) } : {}) });
        fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c), deleteSession: async () => {} });
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => ROWS[id] ? { mode: ROWS[id], provider: ROWS[id] === "user" ? "test" : null,
            subject: ROWS[id] === "user" ? "alice" : null, rootSessionId: id,
            identity: ROWS[id], binding: ROWS[id] === "user" ? "owner-token-broker" : "ambient" } : null,
        getSession: async (id) => ROWS[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null,
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, opened };
}

test("a Run-as-me session's credential server runs through the relay; its session close closes the relay", async (t) => {
    const { manager, configs, opened } = managerFixture(t);
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    const cfg = configs.at(-1).mcpServers?.cred;
    assert.ok(cfg, "the server is kept");
    assert.equal(cfg.env.PILOTSWARM_IDENTITY_RELAY_SOCKET, path.join(manager.workerDefaults.identityMcpRelay().dir, "r.sock"));
    assert.ok(cfg.env.PILOTSWARM_IDENTITY_RELAY_TICKET);
    assert.deepEqual(opened[0], { sessionId: "id-root", server: "cred", credentialTarget: "example-api", approvalWaitMs: 0 });
    await manager.dropWarmSession("id-root");
    assert.ok(opened.some((o) => o.closed === "id-root"), "the relay closes with the session");
});

// A relay a discarded warm session closed is gone: the recreated session's server must name a socket that is open.
function liveRelay(home) {
    const live = new Map();
    let n = 0;
    return {
        dir: home,
        live,
        open: async ({ sessionId, server }) => {
            const key = `${sessionId}\0${server}`;
            if (!live.has(key)) live.set(key, path.join(home, `r${++n}.sock`));
            return { socketPath: live.get(key), ticket: `t${n}`.padEnd(43, "x") };
        },
        closeSession: (id) => { for (const key of [...live.keys()]) if (key.startsWith(`${id}\0`)) live.delete(key); },
        closeAll: () => live.clear(),
    };
}

test("after a turn-0 restart of a warm session, the recreated session's credential server names an open relay socket", async (t) => {
    const relay = liveRelay(fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-live-")));
    t.after(() => fs.rmSync(relay.dir, { recursive: true, force: true }));
    const { manager, configs } = managerFixture(t, relay);
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    const first = configs.length;
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.ok(configs.length > first, "the session was created again");
    const socket = configs.at(-1).mcpServers?.cred?.env?.PILOTSWARM_IDENTITY_RELAY_SOCKET;
    assert.ok(socket, "the server is kept");
    assert.ok([...relay.live.values()].includes(socket), `${socket} must be an open relay, not one the discard closed`);
});

// The relay opens after the warm session's teardown, so the worker may refresh its catalog in between. A server
// admitted as relayed must never start without the relay: it keeps its admitted definition and credential target, or it
// is omitted.
for (const [name, refresh, kept] of [
    ["its credential target vanished", (d) => d.mcpCredentialTargets.delete("cred"), false],
    ["its credential target changed", (d) => d.mcpCredentialTargets.set("cred", "other-api"), false],
    ["it no longer serves the me context", (d) => d.mcpIdentityContexts.set("cred", new Set(["default"])), false],
    ["its definition changed", (d) => { d.baseMcpServers.cred = { ...CRED, args: ["./other-proxy.mjs"] }; }, false],
    ["its definition was removed", (d) => { delete d.baseMcpServers.cred; }, false],
    ["nothing changed (positive control)", () => {}, true],
]) {
    test(`a catalog refresh during the reopen, where ${name}: the relayed server ${kept ? "keeps a fresh relay" : "is omitted, never started plain"}`, async (t) => {
        const relay = liveRelay(fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-refresh-")));
        t.after(() => fs.rmSync(relay.dir, { recursive: true, force: true }));
        const { manager, configs } = managerFixture(t, relay);
        await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
        const firstTicket = configs.at(-1).mcpServers?.cred?.env?.PILOTSWARM_IDENTITY_RELAY_TICKET;
        assert.ok(firstTicket);
        // The refresh lands while the warm session is torn down: after admission, before the deferred reopen.
        const closeSession = relay.closeSession;
        relay.closeSession = (id) => { closeSession(id); refresh(manager.workerDefaults); };
        await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
        const cred = configs.at(-1).mcpServers?.cred;
        if (!kept) {
            assert.equal(cred, undefined, `the server must be omitted, got ${JSON.stringify(cred)}`);
            return;
        }
        assert.ok(cred?.env?.PILOTSWARM_IDENTITY_RELAY_TICKET, "the server keeps the relay");
        assert.notEqual(cred.env.PILOTSWARM_IDENTITY_RELAY_TICKET, firstTicket, "a fresh ticket");
        assert.ok([...relay.live.values()].includes(cred.env.PILOTSWARM_IDENTITY_RELAY_SOCKET));
    });
}

// Admission checks the catalog twice: before and after the capability pass, which awaits the owner lookup. A refresh in
// between must not clear the relay requirement the first check recorded.
test("a catalog refresh between the two admission checks: the relayed server is omitted, never started plain", async (t) => {
    const relay = liveRelay(fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-admit-")));
    t.after(() => fs.rmSync(relay.dir, { recursive: true, force: true }));
    const { manager, configs } = managerFixture(t, relay);
    const targets = manager.workerDefaults.mcpCredentialTargets;
    const get = targets.get.bind(targets);
    let refreshed = false;
    // The first check reads the target; the refresh removes it before the second check.
    targets.get = (name) => {
        const value = get(name);
        if (name === "cred" && !refreshed) { refreshed = true; targets.delete("cred"); }
        return value;
    };
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.ok(refreshed, "the refresh landed after the first check");
    const cred = configs.at(-1).mcpServers?.cred;
    assert.equal(cred, undefined, `the server must be omitted, got ${JSON.stringify(cred)}`);
});

// The CLI drops an MCP server whose first request answers IDENTITY_SIGNIN_PENDING. After the owner approves, the next
// turn must recreate the session so the server connects again; otherwise its tools never come back.
test("a server that answered sign-in pending reconnects on the next turn; without one, the warm session is kept", async (t) => {
    const relay = liveRelay(fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-pending-")));
    t.after(() => fs.rmSync(relay.dir, { recursive: true, force: true }));
    const pending = new Set();
    relay.takeSignInPending = (id) => pending.delete(id);
    const { manager, configs } = managerFixture(t, relay);
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    const afterCreate = configs.length;
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 1 });
    assert.equal(configs.length, afterCreate, "no pending sign-in: the warm session is reused");
    pending.add("id-root");
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 2 });
    assert.equal(configs.length, afterCreate + 1, "the session is resumed, so the dropped server connects again");
    assert.ok([...relay.live.values()].includes(configs.at(-1).mcpServers?.cred?.env?.PILOTSWARM_IDENTITY_RELAY_SOCKET));
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 3 });
    assert.equal(configs.length, afterCreate + 1, "the mark is taken once");
});

test("the relay marks a session whose request answered sign-in pending, once", { skip: SOCKET_SKIP }, async (t) => {
    const relayModule = await loadRelay();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-mark-"));
    const before = process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES;
    process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES = tokenResources();
    const relay = relayModule.createIdentityMcpRelayHost({
        dir, log: () => {},
        send: async () => { throw Object.assign(new Error("Sign-in is pending."), { code: "IDENTITY_SIGNIN_PENDING" }); },
    });
    t.after(() => {
        relay.closeAll(); fs.rmSync(dir, { recursive: true, force: true });
        if (before === undefined) delete process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES; else process.env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES = before;
    });
    const { socketPath, ticket } = await relay.open({ sessionId: "s-pending", server: "wiq", credentialTarget: FIXTURE_RESOURCE_KEY });
    assert.equal(relay.takeSignInPending("s-pending"), false);
    const answer = await new Promise((resolve, reject) => {
        const socket = net.connect(socketPath);
        let buf = "", admitted = false;
        socket.setEncoding("utf8");
        socket.on("error", reject);
        socket.on("data", (chunk) => {
            buf += chunk;
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
                const frame = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
                if (!admitted) { admitted = true; socket.write(`${JSON.stringify(withGrant({ id: 1, method: "POST", url: MCP_URL, headers: {}, body: "{}" }, { sessionId: "s-pending", server: "wiq" }))}\n`); continue; }
                socket.end(); resolve(frame);
            }
        });
        socket.write(`${JSON.stringify({ ticket })}\n`);
    });
    assert.equal(answer.error?.code, "IDENTITY_SIGNIN_PENDING");
    assert.equal(relay.takeSignInPending("s-pending"), true);
    assert.equal(relay.takeSignInPending("s-pending"), false, "taken once");
    assert.equal(relay.takeSignInPending("other"), false);
});

test("a session asks only for its own servers' tokens: a user-only server the worker loaded but the session lacks opens no relay", async (t) => {
    const { manager, configs, opened } = managerFixture(t);
    // The worker loaded workiq (user-only), but this session's map does not attach it.
    manager.workerDefaults.mcpIdentityContexts.set("workiq", new Set(["user"]));
    manager.workerDefaults.mcpCredentialTargets.set("workiq", "workiq");
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(Object.hasOwn(configs.at(-1).mcpServers ?? {}, "workiq"), false);
    const servers = opened.filter((o) => o.sessionId).map((o) => o.server);
    assert.deepEqual(servers, ["cred"], "no relay, so no Work IQ token request and no prompt");
});

test("a cluster session's servers are unchanged: no relay, no ticket", async (t) => {
    const { manager, configs, opened } = managerFixture(t);
    await manager.getOrCreate("m-root", { toolNames: [] }, { turnIndex: 0 });
    assert.deepEqual(configs.at(-1).mcpServers?.cred, CRED);
    assert.equal(opened.filter((o) => o.sessionId).length, 0);
});

test("without a relay, a Run-as-me session drops the credential server (fail closed)", async (t) => {
    const before = console.warn;
    console.warn = () => {};
    t.after(() => { console.warn = before; });
    const { manager, configs } = managerFixture(t, null);
    manager.workerDefaults.identityMcpRelay = () => null;
    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(Object.hasOwn(configs.at(-1).mcpServers ?? {}, "cred"), false);
});

test("without a token, a relay request answers sign-in pending at once, with the approval link", { skip: SOCKET_SKIP }, async (t) => {
    const cold = await warmTokens();
    const requests = [];
    const tokens = {
        ...cold,
        async getStoredToken() { return null; },
        async findOpenRequest() { return null; },
        async createRequest(input) { requests.push(input); return { generation: 0, ownerGeneration: 0 }; },
    };
    const { relay, sent } = await wire(t, { tokensOverride: tokens, envExtra: { PILOTSWARM_PORTAL_URL: "https://portal.example.test" } });
    const { socketPath, ticket } = await relay.open({ sessionId: "s1", server: "icm-ro", credentialTarget: FIXTURE_RESOURCE_KEY });
    const c = await connect(socketPath);
    assert.deepEqual(await c.send({ ticket }), { ok: true });
    const started = Date.now();
    const answer = await c.send(request(9));
    assert.ok(Date.now() - started < 5_000, "the relay does not wait for the owner");
    assert.equal(answer.id, 9);
    assert.equal(answer.error?.code, "IDENTITY_SIGNIN_PENDING", JSON.stringify(answer));
    assert.equal(answer.error.approvalUrl, `https://portal.example.test/?session=${ROOT}`);
    assert.ok(typeof answer.error.requestId === "string" && answer.error.requestId.length > 0);
    assert.ok(answer.error.expiresAt - Date.now() > 11 * 3_600_000, "the request stays open for hours");
    assert.match(answer.error.message, /pending; nothing was sent/);
    assert.equal(requests.length, 1);
    assert.equal(sent.length, 0, "nothing reached the service");
    c.close();
});

// A user-only server limited to one named agent reaches a Run-as-me
// tree only through that agent: a Generic root never gets it, a child bound to the agent does, through the relay.
test("a user-only server limited to a named agent reaches a Run-as-me tree only through that agent's child", async (t) => {
    const { manager, configs, opened } = managerFixture(t);
    declareRunAsMeToolAccess({ mcpServers: { cred: ["get_incident"], userapi: ["fetch"] } });
    const USER_API = { type: "stdio", command: "node", args: ["./userapi-proxy.mjs"], tools: ["fetch"] };
    // The worker's catalog serves the agent's server too.
    publishTestMcpCatalog({ cred: CRED, userapi: USER_API }, { cred: "example-api", userapi: "userapi" });
    const d = manager.workerDefaults;
    d.mcpIdentityContexts.set("userapi", new Set(["user"]));
    d.mcpCredentialTargets.set("userapi", "userapi");
    d.agentMcpServers = { assistant: { userapi: USER_API } };
    d.agentPromptLookup = { assistant: { prompt: "assistant", kind: "app-agent", toolNames: [], descriptor: { name: "assistant" } } };
    manager.sessionCatalog.recordEvents = async () => {};
    d.runAsMeAgentEligibility = () => ({ eligible: true, blockers: [], warnings: [] });
    ROWS["id-child"] = "user";
    ROWS["m-child"] = "default";
    t.after(() => { delete ROWS["id-child"]; delete ROWS["m-child"]; });

    await manager.getOrCreate("id-root", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(Object.hasOwn(configs.at(-1).mcpServers ?? {}, "userapi"), false, "a Generic owner-bound root has no user server");

    await manager.getOrCreate("id-child", { toolNames: [], boundAgentName: "assistant" }, { turnIndex: 0 });
    const relayed = configs.at(-1).mcpServers?.userapi;
    assert.ok(relayed, "the agent's child in an owner-bound tree keeps the user server");
    assert.ok(relayed.env?.PILOTSWARM_IDENTITY_RELAY_TICKET, "and runs it through the relay");
    assert.ok(opened.some((o) => o.sessionId === "id-child" && o.server === "userapi" && o.credentialTarget === "userapi"));

    await manager.getOrCreate("m-child", { toolNames: [], boundAgentName: "assistant" }, { turnIndex: 0 });
    assert.equal(Object.hasOwn(configs.at(-1).mcpServers ?? {}, "userapi"), false, "a managed child of the same agent does not");
});

test("a relay that fails to open drops the server and logs only a fixed line", async () => {
    const { identityMcpRelayServers, IDENTITY_MCP_RELAY_SOCKET_ENV } = await loadRelay();
    // The credential field is built at run time, so no literal "name=value" pair is in the source.
    const field = ["pass", "word"].join("");
    const failures = {
        err: Object.assign(new Error(`${field}=SENTINEL-RELAY-ERR-1`), { code: "SENTINEL-RELAY-CODE-2" }),
        str: "SENTINEL-RELAY-STR-3",
    };
    const relay = {
        dir: "/x",
        open: async ({ server }) => {
            if (Object.hasOwn(failures, server)) throw failures[server];
            return { socketPath: "/x/ok.sock", ticket: "t".repeat(43) };
        },
        closeSession() {},
        closeAll() {},
    };
    const servers = { err: { command: "node" }, str: { command: "node" }, ok: { command: "node" }, plain: { command: "node" } };
    const targets = new Map([["err", "SENTINEL-RELAY-TARGET-4"], ["str", "SENTINEL-RELAY-TARGET-4"], ["ok", "ta"]]);
    const methods = ["warn", "error", "log", "info", "debug"];
    const consoleCalls = [];
    const saved = methods.map((m) => console[m]);
    for (const m of methods) console[m] = (...args) => { consoleCalls.push(args); };
    const logged = [];
    let out;
    try {
        out = await identityMcpRelayServers(servers, "s-drop", targets, relay, (...args) => logged.push(args));
    } finally {
        methods.forEach((m, i) => { console[m] = saved[i]; });
    }
    assert.deepEqual(Object.keys(out), ["ok", "plain"], "each server whose relay did not open is dropped; the others stay");
    assert.equal(out.ok.env[IDENTITY_MCP_RELAY_SOCKET_ENV], "/x/ok.sock");
    assert.deepEqual(out.plain, servers.plain);
    for (const marker of ["SENTINEL-RELAY-ERR-1", "SENTINEL-RELAY-CODE-2", "SENTINEL-RELAY-STR-3", "SENTINEL-RELAY-TARGET-4"]) {
        for (const args of [...logged, ...consoleCalls]) {
            for (const arg of args) assert.equal(String(arg).includes(marker), false, `${marker} must not be logged`);
        }
    }
    assert.deepEqual(logged, [[RELAY_DROPPED_LINE], [RELAY_DROPPED_LINE]], "exactly one fixed line per dropped server");
    assert.deepEqual(consoleCalls, [], "nothing goes to the console");

    const quiet = [];
    await identityMcpRelayServers({ ok: { command: "node" } }, "s-ok", new Map([["ok", "ta"]]), relay, (...args) => quiet.push(args));
    assert.deepEqual(quiet, [], "a relay that opens logs nothing");
});
