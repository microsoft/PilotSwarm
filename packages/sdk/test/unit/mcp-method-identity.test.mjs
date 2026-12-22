/**
 * One declaration per MCP method ("mcp:<server>/<method>"), checked on every method call.
 *
 * Each method's row decides every call of that method: the session's pre-tool hooks check each MCP tool call on its
 * exact (server, method) row, and the identity relay checks each HTTP request of a credentialed server before it asks
 * for a credential: under its call's live grant, on the call's own row for the caller, with the grant's Y. An admitted
 * request carries Y's credential (runAs inherit: the caller's own), a server that runs as an identity with no relay
 * route is never given the caller's, and a refused call asks for no credential and sends nothing. The service end
 * is a loopback HTTP MCP server that checks the Authorization header of every protected method itself.
 * Only the external edges are fakes: the token store (the credential provider), the network hop to the loopback server.
 *
 * Run: node --test test/unit/mcp-method-identity.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import {
    createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, storedBearerCredential,
} from "../support/identity-token-fixture.mjs";
import { declareMcpToolIdentities, validateMcpToolIdentities, validateToolIdentityDeclarations, identityRegistry, publishMcpToolPolicy } from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { resolveSessionIdentityId } from "../../dist/identity-sessions.js";
import { withToolIdentityDeny } from "../../dist/session-manager.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { withGrant } from "../helpers/mcp-grants.mjs";

const relayModule = await import("../../dist/identity-mcp-relay.js");
const audit = await import("../../dist/identity-tool-audit.js");
const userFetch = await import("../../dist/identity-user-fetch.js");

const OWNER = Object.freeze({ provider: "entra", subject: "oid-owner" });
const ROOT = "root-methods";
const MCP_URL = `https://${FIXTURE_RESOURCE_HOST}/mcp`;
const SOCKET_SKIP = process.platform === "win32" ? "the relay serves owner-only Unix sockets, which Windows does not provide" : false;
const realFetch = globalThis.fetch;

// { default, user }, one row per method (search, fetch), the same row for both methods of a server: docs runs as its
// caller, notes runs as the default identity for both, writer admits only the default identity, and closed admits
// nobody. All four are credentialed in the worker's catalog (the same target), so only the declaration differs.
// "mixed" (hook test only) admits the user on search and not on fetch.
useRunAsMeRegistry();
const both = (row) => ({ tools: { search: row, fetch: row } });
declareMcpToolIdentities({
    docs: both({ visibleTo: ["default", "user"], runAs: "inherit" }),
    notes: both({ visibleTo: ["default", "user"], runAs: "default" }),
    writer: both({ visibleTo: ["default"], runAs: "inherit" }),
    closed: both({ visibleTo: [], runAs: "inherit" }),
    mixed: { tools: { search: { visibleTo: ["default", "user"], runAs: "inherit" }, fetch: { visibleTo: ["default"], runAs: "inherit" } } },
});
identityRegistry(); // sealed at its first read, as in production
validateToolIdentityDeclarations({
    builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
    tools: [],
    toolScopeOverrides: {},
});
validateMcpToolIdentities(Object.fromEntries(["docs", "notes", "writer", "closed", "mixed"].map((name) => [name, { transport: "http" }])));
/** A session's trusted MCP servers: a deployment server's canonical id is its own name. */
const sessionServers = (names) => new Map(names.map((name) => [name, name]));

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims) => `${b64u({ typ: "JWT", alg: "none" })}.${b64u(claims)}.fixture-sig`;
const GOOD_TOKEN = jwt({ aud: FIXTURE_RESOURCE, oid: OWNER.subject, exp: Math.floor(Date.now() / 1000) + 3600 });
const WRONG_AUDIENCE_TOKEN = jwt({ aud: "api://other", oid: OWNER.subject, exp: Math.floor(Date.now() / 1000) + 3600 });

const tokenResources = () => JSON.stringify({
    [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE, hosts: [FIXTURE_RESOURCE_HOST] },
});

/** The loopback MCP server: two protected methods; it authorizes every call itself (token, owner, expiry, audience). */
async function mcpServer(t) {
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            let rpc = null;
            try { rpc = JSON.parse(body); } catch {}
            const method = rpc?.params?.name ?? rpc?.method ?? null;
            const authorization = req.headers.authorization ?? null;
            let verdict = "missing";
            const match = /^Bearer ([^.\s]+)\.([^.\s]+)\.([^.\s]+)$/.exec(authorization ?? "");
            if (match) {
                let claims = null;
                try { claims = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8")); } catch {}
                if (!claims) verdict = "malformed";
                else if (claims.aud !== FIXTURE_RESOURCE) verdict = "wrong-audience";
                else if (claims.oid !== OWNER.subject) verdict = "wrong-owner";
                else if (!(claims.exp * 1000 > Date.now())) verdict = "expired";
                else verdict = "ok";
            } else if (authorization) verdict = "malformed";
            received.push({ method, authorization, verdict });
            const ok = verdict === "ok";
            res.writeHead(ok ? 200 : 401, { "content-type": "application/json", "mcp-session-id": "loopback-1" });
            res.end(JSON.stringify(ok
                ? { jsonrpc: "2.0", id: rpc?.id ?? null, result: { content: [{ type: "text", text: `${method} done` }] } }
                : { jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32001, message: `unauthorized: ${verdict}` } }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { received, origin: `http://127.0.0.1:${server.address().port}` };
}

/** The token store the broker reads: one sealed token for the owner; every lookup is recorded. */
async function tokenStore(token) {
    const lookups = [];
    const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
        purpose: "cache", rootSessionId: ROOT, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, token, storedBearerCredential(FIXTURE_RESOURCE_KEY, tokenResources()));
    return {
        lookups,
        async getStoredToken(root, resource, owner) {
            lookups.push({ root, resource, provider: owner?.provider, subject: owner?.subject });
            return root === ROOT && resource === FIXTURE_RESOURCE_KEY && owner?.subject === OWNER.subject
                ? { envelope, expiresAt: Date.now() + 3_600_000, generation: 0, ownerGeneration: 0 } : null;
        },
        async isCurrent({ generation, ownerGeneration }) { return generation === 0 && ownerGeneration === 0; },
        async putStoredToken() { return true; },
        async revokeStoredToken() { return false; },
        async evictStoredToken() { return false; },
        async createRequest() { lookups.push({ request: true }); return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
}

/**
 * The real relay over the real user delegation. The session's stored identity is a Run-as-me row; the relay resolves its
 * caller with the same function the session manager uses. `fetch` is the network edge: it forwards the request the real
 * code built, headers unchanged, to the loopback server.
 */
async function wire(t, { token = GOOD_TOKEN, stored = { mode: "user", identity: "user", binding: "owner-token-broker" } } = {}) {
    const loopback = await mcpServer(t);
    const tokens = await tokenStore(token);
    const storedIdentity = { current: stored };
    const catalog = {
        identityTokenStore: () => tokens,
        recordEvents: async () => {},
        getSessionIdentity: async (sessionId) => ({ rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, sessionId, ...storedIdentity.current }),
        identityToolCallStore: () => audit.createMemoryIdentityToolCallStore(),
    };
    const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_SESSIONS: "1", PILOTSWARM_IDENTITY_TOKEN_RESOURCES: tokenResources() };
    const fetch = async (input, init) => {
        const url = new URL(String(typeof input === "string" ? input : input?.url ?? input));
        assert.equal(url.host, FIXTURE_RESOURCE_HOST, "the relay only sends to the target's host");
        return realFetch(`${loopback.origin}${url.pathname}`, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body });
    };
    const delegation = userFetch.createIdentityUserDelegation({ catalog, env, fetch, log: () => {} });
    assert.ok(delegation, "the delegation is on");
    const callerIdentity = async (sessionId) => {
        const row = await catalog.getSessionIdentity(sessionId);
        return resolveSessionIdentityId(row.identity ?? null, null, row.binding ?? null);
    };
    const relay = relayModule.createIdentityMcpRelayHost({ delegation, env, log: () => {}, callerIdentity });
    t.after(() => { relay.closeAll(); fs.rmSync(relay.dir, { recursive: true, force: true }); });
    return { relay, loopback, tokens, storedIdentity };
}

async function connect(socketPath, t) {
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
    const next = () => new Promise((resolve) => { if (frames.length) resolve(frames.shift()); else waiting.push(resolve); });
    return { send: (frame) => { socket.write(`${JSON.stringify(frame)}\n`); return next(); } };
}

/** One MCP method call as the server process sends it through the relay; its own Authorization is never honoured. */
const call = (id, name) => ({
    id, method: "POST", url: MCP_URL,
    headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer from-the-process" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }),
});

async function session(t, wired, server) {
    const { socketPath, ticket } = await wired.relay.open({ sessionId: "s1", server, credentialTarget: FIXTURE_RESOURCE_KEY });
    const client = await connect(socketPath, t);
    assert.deepEqual(await client.send({ ticket }), { ok: true });
    // Each request carries its call's grant, as the session's STDIO host gives it to the process.
    const send = client.send;
    client.send = (frame) => send(withGrant(frame, { sessionId: "s1", server }));
    return client;
}

test("runAs inherit: every method goes out with the executor's own token, which the server accepts", { skip: SOCKET_SKIP }, async (t) => {
    const wired = await wire(t);
    const client = await session(t, wired, "docs");
    for (const [id, name] of [[1, "search"], [2, "fetch"]]) {
        const answer = await client.send(call(id, name));
        assert.equal(answer.status, 200, JSON.stringify(answer));
        assert.match(answer.body, new RegExp(`${name} done`));
        assert.ok(!JSON.stringify(answer).includes(GOOD_TOKEN), "the token never reaches the server process");
    }
    assert.deepEqual(wired.loopback.received, [
        { method: "search", authorization: `Bearer ${GOOD_TOKEN}`, verdict: "ok" },
        { method: "fetch", authorization: `Bearer ${GOOD_TOKEN}`, verdict: "ok" },
    ]);
    const asked = wired.tokens.lookups.filter((l) => !l.request);
    assert.ok(asked.length >= 1, "the credential provider was asked");
    for (const lookup of asked) {
        assert.deepEqual(lookup, { root: ROOT, resource: FIXTURE_RESOURCE_KEY, provider: OWNER.provider, subject: OWNER.subject },
            "for the executor (the session's owner) and the server's audience only");
    }
});

test("a credential the server does not accept is rejected by the server, and the call is not retried", { skip: SOCKET_SKIP }, async (t) => {
    const wired = await wire(t, { token: WRONG_AUDIENCE_TOKEN });
    const client = await session(t, wired, "docs");
    const answer = await client.send(call(1, "search"));
    assert.equal(answer.status, 401, JSON.stringify(answer));
    assert.deepEqual(wired.loopback.received, [{ method: "search", authorization: `Bearer ${WRONG_AUDIENCE_TOKEN}`, verdict: "wrong-audience" }],
        "one request, no retry");
    // And without any Authorization the server refuses too: it is the server that authorizes.
    const plain = await realFetch(`${wired.loopback.origin}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "fetch" } }) });
    assert.equal(plain.status, 401);
    assert.equal(wired.loopback.received.at(-1).verdict, "missing");
});

test("runAs an identity with no relay route (the ambient default): never the caller's credential; nothing is asked for or sent", { skip: SOCKET_SKIP }, async (t) => {
    const wired = await wire(t);
    const client = await session(t, wired, "notes");
    for (const [id, name] of [[1, "search"], [2, "fetch"]]) {
        const answer = await client.send(call(id, name));
        assert.equal(answer.error?.code, "IDENTITY_RELAY_EXECUTOR_UNAVAILABLE", JSON.stringify(answer));
    }
    assert.deepEqual(wired.tokens.lookups, [], "no credential lookup");
    assert.deepEqual(wired.loopback.received, [], "no request");
});

test("a caller the declaration does not admit, or an empty caller list: no credential request and no send, for every method", { skip: SOCKET_SKIP }, async (t) => {
    const wired = await wire(t);
    for (const server of ["writer", "closed"]) {
        const client = await session(t, wired, server);
        for (const [id, name] of [[1, "search"], [2, "fetch"]]) {
            const answer = await client.send(call(id, name));
            assert.equal(answer.error?.code, "TOOL_CALLER_DENIED", `${server} ${name}: ${JSON.stringify(answer)}`);
        }
    }
    assert.deepEqual(wired.tokens.lookups, []);
    assert.deepEqual(wired.loopback.received, []);
});

test("each method call is checked on its own: a caller that can no longer be established is refused mid-connection", { skip: SOCKET_SKIP }, async (t) => {
    const wired = await wire(t);
    const client = await session(t, wired, "docs");
    assert.equal((await client.send(call(1, "search"))).status, 200);
    const lookupsBefore = wired.tokens.lookups.length;
    wired.storedIdentity.current = { mode: "user", identity: "nobody-registered" };
    const answer = await client.send(call(2, "fetch"));
    assert.equal(answer.error?.code, "IDENTITY_LOOKUP_UNAVAILABLE", JSON.stringify(answer));
    assert.equal(wired.tokens.lookups.length, lookupsBefore, "no credential request for the refused call");
    assert.deepEqual(wired.loopback.received.map((r) => r.method), ["search"], "the refused method was not sent");
});

test("the pre-tool hook checks every MCP method call on its own (server, method) row", async () => {
    const inner = [];
    const hooks = (caller) => withToolIdentityDeny({ onPreMcpToolCall: async (input) => { inner.push([caller, input.serverName, input.toolName]); } },
        { resolveCaller: async () => caller, mcpServers: sessionServers(["docs", "notes", "writer", "closed", "mixed"]) });
    const user = hooks("user");
    for (const toolName of ["search", "fetch"]) {
        await user.onPreMcpToolCall({ serverName: "docs", toolName }, {});
        await user.onPreMcpToolCall({ serverName: "notes", toolName }, {});
    }
    for (const server of ["writer", "closed"]) {
        for (const toolName of ["search", "fetch"]) {
            await assert.rejects(user.onPreMcpToolCall({ serverName: server, toolName }, {}), /^Error: TOOL_CALLER_DENIED/);
        }
    }
    await hooks("default").onPreMcpToolCall({ serverName: "writer", toolName: "fetch" }, {});
    await assert.rejects(hooks("default").onPreMcpToolCall({ serverName: "closed", toolName: "fetch" }, {}), /TOOL_CALLER_DENIED/);
    // Per method: one method of a server may admit a caller its other method refuses.
    await user.onPreMcpToolCall({ serverName: "mixed", toolName: "search" }, {});
    await assert.rejects(user.onPreMcpToolCall({ serverName: "mixed", toolName: "fetch" }, {}), /^Error: TOOL_CALLER_DENIED/);
    // A method without a row, and a server that is not the session's: refused for every caller, the default one included.
    for (const caller of ["user", "default"]) {
        await assert.rejects(hooks(caller).onPreMcpToolCall({ serverName: "docs", toolName: "delete" }, {}), /^Error: MCP_TOOL_UNDECLARED/);
        await assert.rejects(hooks(caller).onPreMcpToolCall({ serverName: "other", toolName: "search" }, {}), /^Error: MCP_TOOL_UNDECLARED/);
    }
    assert.deepEqual(inner, [
        ["user", "docs", "search"], ["user", "notes", "search"], ["user", "docs", "fetch"], ["user", "notes", "fetch"], ["default", "writer", "fetch"],
        ["user", "mixed", "search"],
    ]);
    assert.equal(identityRegistry().get("user")?.id, "user");
});

test("STDIO: allowed callers share one server process; a refused call writes nothing to its stdin", async (t) => {
    // A stand-in STDIO server: counts the lines it reads and answers each.
    const child = spawn(process.execPath, ["-e", `
        let n = 0; let buf = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { buf = buf.slice(i + 1); n++; process.stdout.write(JSON.stringify({ n }) + "\\n"); } });
    `], { stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => child.kill());
    child.stdout.setEncoding("utf8");
    const answers = [];
    child.stdout.on("data", (c) => { for (const line of c.split("\n").filter(Boolean)) answers.push(JSON.parse(line)); });
    const handles = new Set();
    // One dispatcher per caller session, every one in front of the same process handle.
    const dispatcher = (caller, server) => {
        const hooks = withToolIdentityDeny({}, { resolveCaller: async () => caller, mcpServers: sessionServers([server]) });
        return async (toolName) => {
            await hooks.onPreMcpToolCall({ serverName: server, toolName }, {});
            handles.add(child.pid);
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: toolName } })}\n`);
        };
    };
    await dispatcher("default", "docs")("search");
    await dispatcher("user", "docs")("fetch");
    await assert.rejects(dispatcher("user", "writer")("search"), /TOOL_CALLER_DENIED/);
    await assert.rejects(dispatcher("default", "closed")("fetch"), /TOOL_CALLER_DENIED/);
    const deadline = Date.now() + 5000;
    while (answers.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(answers, [{ n: 1 }, { n: 2 }], "exactly the two admitted calls reached stdin");
    assert.equal(handles.size, 1, "one process for both allowed callers");
});

test("3b: the server's members restrict the relay too: a caller the server does not list asks for no credential and sends nothing", { skip: SOCKET_SKIP }, async (t) => {
    // The same rows as above (docs admits default and user); the published catalog now says docs serves default only.
    const servers = ["docs", "notes", "writer", "closed", "mixed"];
    const catalog = Object.fromEntries(servers.map((name) => [name, { transport: "http", url: MCP_URL, credentialTarget: FIXTURE_RESOURCE_KEY }]));
    publishMcpToolPolicy({ catalog, members: Object.fromEntries(servers.map((name) => [name, ["default"]])) });
    t.after(() => publishMcpToolPolicy({ catalog }));
    const wired = await wire(t);
    const client = await session(t, wired, "docs");
    for (const [id, name] of [[1, "search"], [2, "fetch"]]) {
        const answer = await client.send(call(id, name));
        assert.equal(answer.error?.code, "TOOL_CALLER_DENIED", `docs ${name}: ${JSON.stringify(answer)}`);
    }
    assert.deepEqual(wired.tokens.lookups, [], "no credential request");
    assert.deepEqual(wired.loopback.received, [], "no send");
});
