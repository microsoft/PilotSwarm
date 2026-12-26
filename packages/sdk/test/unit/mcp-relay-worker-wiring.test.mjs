/**
 * Row 15, worker wiring: the identity MCP relay the worker builds checks each request for the session's trusted caller.
 *
 * mcp-method-identity.test.mjs builds the relay itself and passes callerIdentity in. This file starts a real
 * PilotSwarmWorker and takes the relay from the accessor the session manager uses (workerDefaults.identityMcpRelay),
 * so the worker's own construction (delegation, stop baseline, callerIdentity = sessionManager.mcpCallerIdentityId)
 * is what runs. Fakes are only the external edges: the session database (catalog with its token store), the token
 * key vault (fixture), the upstream MCP HTTP server (loopback) and the network hop to it (fetch). The orchestration
 * store is the real in-memory SQLite provider.
 *
 * Run: node --test test/unit/mcp-relay-worker-wiring.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import {
    createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, storedBearerCredential,
} from "../support/identity-token-fixture.mjs";
import * as registry from "../../dist/identity-registry.js";
import { runtimeStorageProviders } from "../../dist/storage-providers.js";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { withGrant } from "../helpers/mcp-grants.mjs";

const audit = await import("../../dist/identity-tool-audit.js");

const SOCKET_SKIP = process.platform === "win32" ? "the relay serves owner-only Unix sockets, which Windows does not provide" : false;
// Every test here is bounded: a host, relay or gate that cannot answer fails the test instead of holding the run open.
const BOUNDED = Object.freeze({ timeout: 60_000 });
const OWNER = Object.freeze({ provider: "entra", subject: "oid-owner" });
const ROOT = "root-wiring";
const MCP_URL = `https://${FIXTURE_RESOURCE_HOST}/mcp`;
const STORAGE_PROVIDER = "relay-wiring-fake";

// { default, user }; one row per method the test calls: docs' admit the caller (runAs inherit), writer's admit only
// default, closed's admit nobody. The worker validates these rows against its loaded catalog at startup.
const { declareMcpToolIdentities } = registry;
const ROWS = {
    docs: { tools: { search: { visibleTo: ["default", "user"], runAs: "inherit" }, fetch: { visibleTo: ["default", "user"], runAs: "inherit" } } },
    writer: { tools: { search: { visibleTo: ["default"], runAs: "inherit" } } },
    closed: { tools: { search: { visibleTo: [], runAs: "inherit" } } },
};
useRunAsMeRegistry();
declareMcpToolIdentities(ROWS);

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const TOKEN = `${b64u({ typ: "JWT", alg: "none" })}.${b64u({ aud: FIXTURE_RESOURCE, oid: OWNER.subject, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture-sig`;
const TOKEN_RESOURCES = JSON.stringify({
    [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE, hosts: [FIXTURE_RESOURCE_HOST] },
});

/** The upstream MCP server: records every request it receives. */
async function upstream(t) {
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            let rpc = null;
            try { rpc = JSON.parse(body); } catch {}
            received.push({ method: rpc?.params?.name ?? null, authorization: req.headers.authorization ?? null });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, result: { content: [{ type: "text", text: "done" }] } }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { received, origin: `http://127.0.0.1:${server.address().port}` };
}

/** The session database edge: a token store holding one sealed token for the owner, and each session's stored identity. */
async function sessionDatabase() {
    const lookups = [];
    // The dispatch check (the broker's last read before a send) can be held by a test.
    const hold = { promise: null, checks: 0 };
    const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
        purpose: "cache", rootSessionId: ROOT, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, TOKEN, storedBearerCredential(FIXTURE_RESOURCE_KEY, TOKEN_RESOURCES));
    const tokens = {
        async getStoredToken(root, resource, owner) {
            lookups.push({ root, resource, subject: owner?.subject });
            return root === ROOT && resource === FIXTURE_RESOURCE_KEY && owner?.subject === OWNER.subject
                ? { envelope, expiresAt: Date.now() + 3_600_000, generation: 0, ownerGeneration: 0 } : null;
        },
        async isCurrent({ generation, ownerGeneration }) {
            hold.checks++;
            if (hold.promise) await hold.promise;
            return generation === 0 && ownerGeneration === 0;
        },
        async putStoredToken() { return true; },
        async revokeStoredToken() { return false; },
        async evictStoredToken() { return false; },
        async createRequest() { lookups.push({ request: true }); return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
    const toolCalls = audit.createMemoryIdentityToolCallStore();
    const catalog = {
        async initialize() {},
        async close() {},
        async getSession() { return null; },
        async listSessions() { return []; },
        async updateSession() {},
        async recordEvents() {},
        async workerHeartbeat() {},
        identityTokenStore: () => tokens,
        identityToolCallStore: () => toolCalls,
        // Every session is a Run-as-me row (identity "user" on its owner-token-broker pin), except one whose identity
        // names nothing registered (left as it was: no pin).
        async getSessionIdentity(sessionId) {
            return { rootSessionId: ROOT, sessionId, provider: OWNER.provider, subject: OWNER.subject, mode: "user",
                ...(sessionId === "s-unregistered" ? { identity: "nobody-registered" } : { identity: "user", binding: "owner-token-broker" }) };
        },
    };
    return { catalog, lookups, hold };
}

const factStore = new Proxy({}, {
    get: (_, prop) => (prop === "then" ? undefined : async () => (prop === "initialize" || prop === "close" ? undefined : null)),
});

function plugin() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-relaywire-plugin-"));
    const server = (name) => ({
        type: "http", url: `${MCP_URL}?s=${name}`, tools: ["*"], identityContexts: ["default", "user"], identityContextsVersion: 2,
        credentialTarget: FIXTURE_RESOURCE_KEY,
    });
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "relaywire", version: "1.0.0" }));
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ docs: server("docs"), writer: server("writer"), closed: server("closed") }));
    return dir;
}

/** A started worker over the fakes; answers the relay the session manager would use, and the edges' records. */
async function startedWorker(t) {
    const loopback = await upstream(t);
    const db = await sessionDatabase();
    runtimeStorageProviders[STORAGE_PROVIDER] = {
        id: STORAGE_PROVIDER,
        capabilities: { enhancedFactStore: false, graphStore: false, embeddingSupport: false },
        async createSessionCatalog() { return db.catalog; },
        async createFactStore() { return factStore; },
    };
    t.after(() => { delete runtimeStorageProviders[STORAGE_PROVIDER]; });

    const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_SESSIONS: "1", PILOTSWARM_IDENTITY_TOKEN_RESOURCES: TOKEN_RESOURCES };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

    // The network hop: the upstream host goes to the loopback server; every other host (the fixture vault) is unchanged.
    const before = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        const url = new URL(String(typeof input === "string" ? input : input?.url ?? input));
        if (url.hostname !== FIXTURE_RESOURCE_HOST) return before(input, init);
        return before(`${loopback.origin}${url.pathname}${url.search}`, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body });
    };
    t.after(() => { globalThis.fetch = before; });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-relaywire-"));
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        storageConfig: {
            runtime: { provider: STORAGE_PROVIDER, url: "sqlite::memory:", useManagedIdentity: false },
            duroxide: { provider: "postgres", url: "sqlite::memory:", useManagedIdentity: false },
        },
        disableManagementAgents: true,
        sessionStateDir: path.join(root, "sessions"),
        pluginDirs: [plugin()],
        workerNodeId: "relaywire",
    });
    await worker.start();
    t.after(async () => { await worker.stop(); });
    const relay = worker.sessionManager.workerDefaults.identityMcpRelay?.();
    assert.ok(relay, "the worker built the identity MCP relay");
    return { relay, loopback, lookups: db.lookups, hold: db.hold, worker };
}

async function connect(t, relay, sessionId, server) {
    const { socketPath, ticket } = await relay.open({ sessionId, server, credentialTarget: FIXTURE_RESOURCE_KEY });
    const socket = net.createConnection(socketPath);
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    t.after(() => socket.destroy());
    socket.setEncoding("utf8");
    let buffer = "";
    const frames = [];
    const waiting = [];
    socket.on("data", (chunk) => {
        buffer += chunk;
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) { frames.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
        while (waiting.length && frames.length) waiting.shift()(frames.shift());
    });
    const send = (raw) => new Promise((resolve) => {
        // Each request carries its call's grant, as the session's STDIO host gives it to the process.
        const frame = withGrant(raw, { sessionId, server });
        socket.write(`${JSON.stringify(frame)}\n`);
        if (frames.length) resolve(frames.shift()); else waiting.push(resolve);
    });
    assert.deepEqual(await send({ ticket }), { ok: true });
    return send;
}

const call = (id, name, server) => ({
    id, method: "POST", url: `${MCP_URL}?s=${server}`,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }),
});

test("the worker's relay refuses a caller its server does not admit, and sends an admitted caller's request with that caller's token", { ...BOUNDED, skip: SOCKET_SKIP }, async (t) => {
    const { relay, loopback, lookups } = await startedWorker(t);

    // A "user" caller on a server that admits only default, and on one that admits nobody: no lookup, no request.
    for (const server of ["writer", "closed"]) {
        const send = await connect(t, relay, `s-${server}`, server);
        const answer = await send(call(1, "search", server));
        assert.equal(answer.error?.code, "TOOL_CALLER_DENIED", `${server}: ${JSON.stringify(answer)}`);
    }
    // The caller is the session's own: a session whose stored identity resolves to nobody is refused on docs too.
    const unregistered = await connect(t, relay, "s-unregistered", "docs");
    assert.equal((await unregistered(call(1, "search", "docs"))).error?.code, "IDENTITY_LOOKUP_UNAVAILABLE");
    assert.deepEqual(lookups, [], "no credential lookup for a refused caller");
    assert.deepEqual(loopback.received, [], "no upstream request for a refused caller");

    // The admitted caller: exactly one lookup and one request, carrying the caller's token.
    const send = await connect(t, relay, "s-docs", "docs");
    const answer = await send(call(2, "fetch", "docs"));
    assert.equal(answer.status, 200, JSON.stringify(answer));
    assert.deepEqual(lookups, [{ root: ROOT, resource: FIXTURE_RESOURCE_KEY, subject: OWNER.subject }], "one credential lookup, for the caller");
    assert.deepEqual(loopback.received, [{ method: "fetch", authorization: `Bearer ${TOKEN}` }], "one request with the caller's token");
});

test("B5: the worker fronts each HTTP server with the gate; the owner's route is the real user fetch; a reload during its dispatch check refuses", BOUNDED, async (t) => {
    const { loopback, lookups, hold, worker } = await startedWorker(t);
    const manager = worker.sessionManager;
    const definitions = Object.fromEntries(["docs", "writer"].map((name) => [name, { type: "http", url: `${MCP_URL}?s=${name}`, tools: ["search", "fetch"], timeout: 30_000 }]));
    const cli = await manager._dispatchMcpServers("s-docs", definitions, (name) => worker.mcpCanonicalServerId(name));
    for (const name of ["docs", "writer"]) {
        assert.equal(cli[name].type, "http");
        assert.match(cli[name].url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//, "a local gate endpoint");
        assert.equal(cli[name].headers, undefined, "the CLI holds no header");
        assert.deepEqual(cli[name].tools, ["search", "fetch"]);
        assert.equal(cli[name].timeout, 30_000);
        assert.equal(manager.describeMcpLaunch(cli[name]).url, `${MCP_URL}?s=${name}`, "the gate binds the published upstream");
    }
    const rpc = async (url, id, name) => {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }) });
        return JSON.parse(await res.text());
    };
    const refusal = (reply) => reply?.error?.message?.split(":")[0];

    // A caller writer's row does not admit: no lookup, no send.
    assert.equal(refusal(await rpc(cli.writer.url, 1, "search")), "TOOL_CALLER_DENIED");
    assert.deepEqual(lookups, []);
    // The admitted caller: one lookup and one send with the owner's token, through the worker's real user fetch.
    const ok = await rpc(cli.docs.url, 2, "fetch");
    assert.equal(ok.result?.content?.[0]?.text, "done", JSON.stringify(ok));
    assert.deepEqual(loopback.received, [{ method: "fetch", authorization: `Bearer ${TOKEN}` }]);

    // T4.8: the user fetch's dispatch check waits; a reload removes the caller meanwhile: refused before the send.
    let release;
    hold.promise = new Promise((resolve) => { release = resolve; });
    const checks = hold.checks;
    const pending = rpc(cli.docs.url, 3, "fetch");
    while (hold.checks === checks) await new Promise((resolve) => setTimeout(resolve, 5));
    const before = registry.mcpToolPolicyGeneration();
    registry.publishMcpToolPolicy({ rows: { ...ROWS, docs: { tools: { ...ROWS.docs.tools, fetch: { visibleTo: ["default"], runAs: "inherit" } } } } });
    assert.ok(registry.mcpToolPolicyGeneration() > before);
    release();
    hold.promise = null;
    assert.equal(refusal(await pending), "MCP_DISPATCH_STALE");
    assert.equal(loopback.received.length, 1, "nothing more was sent");
    assert.equal(refusal(await rpc(cli.docs.url, 4, "fetch")), "TOOL_CALLER_DENIED", "the retry is decided on the current row");
    assert.equal(loopback.received.length, 1);
});
