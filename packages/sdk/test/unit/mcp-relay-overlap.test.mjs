/**
 * Overlapping MCP server names at the identity relay (row 11/15 follow-up).
 *
 * The relay checks each request of a credentialed MCP server on that server's own per-method rows (interim rule, until
 * the per-call relay grant: it sends only when some method row of the server admits the caller and runs as the caller).
 * With servers whose names overlap by prefix ("ado" / "ado-rest", "geneva" / "geneva-metrics"), and method names that
 * start with the other server's name, each relay must decide on its own server's rows only, in both directions: the
 * narrow name does not inherit the wide one's callers, and the wide name does not take the narrow one's refusal. A
 * refused request asks for no credential and sends nothing.
 *
 * The harness is the one of mcp-method-identity.test.mjs: the real relay over the real user delegation and broker;
 * only the token store (credential provider) and the network hop to a loopback MCP server are fakes.
 *
 * Run: node --test test/unit/mcp-relay-overlap.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import {
    createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, storedBearerCredential,
} from "../support/identity-token-fixture.mjs";
import { declareMcpToolIdentities, validateMcpToolIdentities, validateToolIdentityDeclarations, identityRegistry } from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { resolveSessionIdentityId } from "../../dist/identity-sessions.js";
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

// { default, user }: "ado" admits the user and "ado-rest" does not (the short name is the wide one); "geneva-metrics"
// admits the user and "geneva" does not (the long name is the wide one). All four use the same credential target, so
// only the declaration differs. Each server declares a row for every method the test sends it, the same row for all.
useRunAsMeRegistry();
const rows = (visibleTo, ...methods) => ({ tools: Object.fromEntries(methods.map((method) => [method, { visibleTo, runAs: "inherit" }])) });
declareMcpToolIdentities({
    "ado": rows(["default", "user"], "rest-list", "ado-rest-list"),
    "ado-rest": rows(["default"], "list", "ado-list"),
    "geneva": rows(["default"], "metrics-query", "geneva-metrics-query"),
    "geneva-metrics": rows(["default", "user"], "geneva_metrics_query", "query"),
});
identityRegistry(); // sealed at its first read, as in production
validateToolIdentityDeclarations({
    builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
    tools: [],
    toolScopeOverrides: {},
});
validateMcpToolIdentities(Object.fromEntries(["ado", "ado-rest", "geneva", "geneva-metrics"].map((name) => [name, { transport: "http" }])));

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

test("OVERLAP-RELAY each relay decides on its own server's row only, in both directions; a refusal asks for nothing and sends nothing", { skip: SOCKET_SKIP }, async (t) => {
    const wired = await wire(t);
    // Method names that start with the other server's name (or its remainder), in both directions.
    const cases = [
        { server: "ado", method: "rest-list", sends: true },
        { server: "ado", method: "ado-rest-list", sends: true },
        { server: "ado-rest", method: "list", sends: false },
        { server: "ado-rest", method: "ado-list", sends: false },
        { server: "geneva", method: "metrics-query", sends: false },
        { server: "geneva", method: "geneva-metrics-query", sends: false },
        { server: "geneva-metrics", method: "geneva_metrics_query", sends: true },
        { server: "geneva-metrics", method: "query", sends: true },
        // A server with no rows at all (an overlapping name too): refused as undeclared, never as another server's row.
        { server: "ado-rest-x", method: "list", sends: false, code: "MCP_TOOL_UNDECLARED" },
    ];
    let id = 0;
    const sent = [];
    for (const c of cases) {
        const client = await session(t, wired, c.server);
        const before = wired.tokens.lookups.length;
        const answer = await client.send(call(++id, c.method));
        if (c.sends) {
            assert.equal(answer.status, 200, `${c.server} ${c.method}: ${JSON.stringify(answer)}`);
            sent.push({ method: c.method, authorization: `Bearer ${GOOD_TOKEN}`, verdict: "ok" });
        } else {
            assert.equal(answer.error?.code, c.code ?? "TOOL_CALLER_DENIED", `${c.server} ${c.method}: ${JSON.stringify(answer)}`);
            assert.equal(wired.tokens.lookups.length, before, `${c.server} ${c.method}: no credential request`);
        }
        assert.deepEqual(wired.loopback.received, sent, `${c.server} ${c.method}: only admitted requests reach the server`);
    }
});
