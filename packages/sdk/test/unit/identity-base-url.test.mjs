/**
 * The approval card, the approval record and the tool audit row show the base URL of the call made as the
 * user: scheme, host and path. Never a query string, never a request body. Each path segment is limited to safe
 * characters (the rest percent-encoded) and the URL is capped at 512 characters. The tool's route template stays for
 * matching and grouping. Synthetic values only.
 *
 * Run: node --test test/unit/identity-base-url.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, BEARER_CREDENTIAL, storedBearerCredential } from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const loadBroker = () => import("../../dist/identity-token-broker.js");
const loadStore = () => import("../../dist/identity-token-store.js");
const loadAudit = () => import("../../dist/identity-tool-audit.js");
const loadTool = () => import("../../dist/identity-user-fetch.js");

const QUERY_URL = `https://${FIXTURE_RESOURCE_HOST}/contoso/Database%20Systems/items/query?api-version=7.1`;
const QUERY_BASE = `https://${FIXTURE_RESOURCE_HOST}/contoso/Database%20Systems/items/query`;
const BODY_CANARY = "body-canary-7731";
const QUERY_BODY = JSON.stringify({ query: `SELECT id FROM items WHERE title = '${BODY_CANARY}'` });
const SEARCH_URL = `https://search.example.test/v2/search`;
const SEARCH_BODY = JSON.stringify({ db: "Samples", q: `events where x == '${BODY_CANARY}' | take 1` });
const DESCRIBE = Object.freeze({ routeTemplate: "/{account}/{project}/items/query", target: "contoso", readOnly: true });
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ROOT = "root-1";
const RESOURCE = Object.freeze({ displayName: "Example API" });

test("a POST shows the base URL: real account, project and path, no query", async () => {
    const { identityBaseUrl } = await loadBroker();
    assert.equal(identityBaseUrl(QUERY_URL), QUERY_BASE);
});

test("a URL with ?api-version=7.1&sig=x stores no '?' and no 'sig'", async () => {
    const { identityBaseUrl, identityTokenCallContext } = await loadBroker();
    const raw = `${QUERY_BASE}?api-version=7.1&sig=x#frag`;
    const base = identityBaseUrl(raw);
    assert.equal(base, QUERY_BASE);
    const ctx = identityTokenCallContext(RESOURCE, { toolName: "example_rest", httpMethod: "POST", httpPath: new URL(raw).pathname, url: raw, describe: DESCRIBE });
    assert.equal(ctx.baseUrl, QUERY_BASE);
    const { sanitizeIdentityTokenRequestContext } = await loadStore();
    const stored = JSON.stringify(sanitizeIdentityTokenRequestContext({ ...ctx, url: raw }));
    assert.equal(stored.includes("?"), false, stored);
    assert.equal(/sig/i.test(stored), false, stored);
    assert.equal(stored.includes("api-version"), false, stored);
});

test("each path segment keeps only safe characters; the rest is percent-encoded; userinfo and other schemes are dropped", async () => {
    const { identityBaseUrl } = await loadBroker();
    assert.equal(identityBaseUrl("https://user:pw@API.Example.test/org/a'b\"c<d>/items"), "https://api.example.test/org/a%27b%22c%3Cd%3E/items");
    assert.equal(identityBaseUrl("https://api.example.test/org/x%E2%80%AEy/items"), "https://api.example.test/org/x%E2%80%AEy/items");
    assert.equal(identityBaseUrl("https://api.example.test/org/a%2Fb"), "https://api.example.test/org/a%2Fb");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "not a url", "", null, 42]) assert.equal(identityBaseUrl(bad), "", String(bad));
});

test("an overlong URL is capped at 512 characters and marked with …", async () => {
    const { identityBaseUrl, IDENTITY_BASE_URL_MAX } = await loadBroker();
    assert.equal(IDENTITY_BASE_URL_MAX, 512);
    const long = `https://api.example.test/org/${"a".repeat(600)}/items?x=1`;
    const base = identityBaseUrl(long);
    assert.equal(base.length, 512);
    assert.ok(base.endsWith("…"));
    assert.ok(!base.includes("?"));
    // A cut never leaves half a percent escape.
    const encoded = identityBaseUrl(`https://api.example.test/org/${" ".repeat(300)}x`);
    assert.ok(encoded.length <= 512 && encoded.endsWith("…"));
    assert.ok(!/%[0-9A-F]?…$/.test(encoded), encoded.slice(-6));
    // The store keeps the whole capped value.
    const { sanitizeIdentityTokenRequestContext } = await loadStore();
    assert.equal(sanitizeIdentityTokenRequestContext({ baseUrl: base }).baseUrl, base);
});

test("the tool's route template is unchanged and still shown as the masked call", async () => {
    const { identityTokenCallContext } = await loadBroker();
    const ctx = identityTokenCallContext(RESOURCE, { toolName: "example_rest", httpMethod: "POST",
        httpPath: "/contoso/Database%20Systems/items/query", url: QUERY_URL, describe: DESCRIBE });
    assert.equal(ctx.maskedCall, "POST /{account}/{project}/items/query");
    assert.equal(ctx.baseUrl, QUERY_BASE);
    // Without a template every segment is masked; the base URL is the same.
    const masked = identityTokenCallContext(RESOURCE, { toolName: "example_rest", httpMethod: "POST",
        httpPath: "/contoso/Database%20Systems/items/query", url: QUERY_URL });
    assert.equal(masked.maskedCall, "POST /{value}/{value}/{value}/{value}");
    assert.equal(masked.baseUrl, QUERY_BASE);
});

// ── The tools: card input, audit row and logs ──

function tokenStore() {
    const tokens = new Map();
    const k = (root, resource, owner) => JSON.stringify([root, resource, owner.provider, owner.subject]);
    return {
        tokens, k,
        async getStoredToken(root, resource, owner) { const row = tokens.get(k(root, resource, owner)); return row ? { ...row, generation: 0, ownerGeneration: 0 } : null; },
        async isCurrent({ generation, ownerGeneration }) { return generation === 0 && ownerGeneration === 0; },
        async putStoredToken() { return true; },
        async revokeStoredToken() { return false; },
        async evictStoredToken() { return false; },
        async createRequest() { return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
}

async function wire() {
    const audit = await loadAudit();
    const tool = await loadTool();
    const auditStore = audit.createMemoryIdentityToolCallStore();
    const store = tokenStore();
    const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
        purpose: "cache", rootSessionId: ROOT, resource: FIXTURE_RESOURCE_KEY, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
    }, "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJpdGVtcy5yZWFkIn0.CANARY-url-sig", storedBearerCredential());
    store.tokens.set(store.k(ROOT, FIXTURE_RESOURCE_KEY, OWNER), { envelope, expiresAt: Date.now() + 3_600_000 });
    const env = {
        ...fixtureKeyProviderEnv(),
        PILOTSWARM_IDENTITY_SESSIONS: "1",
        PILOTSWARM_IDENTITY_TOOL_AUDIT: "on",
    };
    const catalog = {
        identityTokenStore: () => store,
        recordEvents: async () => {},
        getSessionIdentity: async (sessionId) => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, sessionId, identity: "user", binding: "owner-token-broker" }),
        identityToolCallStore: () => auditStore,
    };
    const logs = [];
    const fetchImpl = async () => new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
    const delegation = tool.createIdentityUserDelegation({ catalog, env, fetch: fetchImpl, log: (m) => logs.push(String(m)) });
    const ctx = () => globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore();
    const headers = { "content-type": "application/json" };
    const tools = [
        { name: "example_rest", identityCredential: "user", handler: async (args) => {
            try { const r = await ctx().userFetch({ audience: FIXTURE_RESOURCE, describe: DESCRIBE }, args.url, { method: args.method, body: args.body, headers }); return { status: r.status }; }
            catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
        } },
        { name: "example_query", identityCredential: "user", handler: async () => {
            try { const r = await ctx().userFetch({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/v2/search", readOnly: true } }, SEARCH_URL, { method: "POST", body: SEARCH_BODY, headers }); return { status: r.status }; }
            catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
        } },
    ];
    tool.attachIdentityToolDelegates(tools, delegation);
    const wrap = (t) => {
        assert.equal(typeof t.identityDelegate, "function", `${t.name} has the user-token delegate`);
        return { handler: (args, invocation) => t.identityDelegate(t.handler, ROOT)(args, invocation) };
    };
    return { auditStore, logs, rest: wrap(tools[0]), query: wrap(tools[1]) };
}

const inv = { sessionId: ROOT, durableSessionId: ROOT, agent: "" };

test("the audit row of two POSTs holds the base URL, no query and no body; no log holds the body", async () => {
    const w = await wire();
    const r1 = await w.rest.handler({ url: QUERY_URL, method: "POST", body: QUERY_BODY }, inv);
    assert.equal(r1.status, 200, JSON.stringify(r1));
    const r2 = await w.query.handler({}, inv);
    assert.equal(r2.status, 200, JSON.stringify(r2));
    const rows = w.auditStore.calls;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].baseUrl, QUERY_BASE);
    assert.equal(rows[1].baseUrl, SEARCH_URL);
    const dump = JSON.stringify([rows, w.logs]);
    assert.equal(dump.includes(BODY_CANARY), false, "no body in the audit row or the logs");
    assert.equal(dump.includes("?"), false, "no query in the audit row or the logs");
    assert.equal(dump.includes("api-version"), false);
});

test("the broker's card input from a POST carries the URL but never the body; the card holds the base URL only", async () => {
    const tool = await loadTool();
    const { identityTokenCallContext } = await loadBroker();
    const asked = [];
    const broker = { async getToken(req) { asked.push(req); return { token: "t", credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 60_000, lease: null }; }, async assertCurrent() {} };
    const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_SESSIONS: "1" };
    const userFetch = tool.createIdentityUserFetch({ broker, env,
        resolveIdentity: async () => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" }),
        fetch: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), log: () => {} })({ ...inv, toolName: "example_rest" });
    await userFetch({ audience: FIXTURE_RESOURCE, describe: DESCRIBE }, QUERY_URL, { method: "POST", body: QUERY_BODY, headers: { "content-type": "application/json" } });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].resourceKey, FIXTURE_RESOURCE_KEY);
    assert.equal(JSON.stringify(asked[0]).includes(BODY_CANARY), false, "the body never reaches the broker");
    const card = identityTokenCallContext(RESOURCE, asked[0].call);
    assert.equal(card.baseUrl, QUERY_BASE);
    assert.equal(card.maskedCall, "POST /{account}/{project}/items/query");
    const text = JSON.stringify(card);
    assert.equal(text.includes(BODY_CANARY) || text.includes("?") || text.includes("api-version"), false, text);
});
