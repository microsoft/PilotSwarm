/**
 * UX-2 — the approval card, the approval record and the tool audit row show the base URL of the call made as the
 * user: scheme, host and path. Never a query string, never a request body. Each path segment is limited to safe
 * characters (the rest percent-encoded) and the URL is capped at 512 characters. The route template stays for
 * matching and grouping. Synthetic values only.
 *
 * Run: node --test test/unit/identity-base-url.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

const loadBroker = () => import("../../dist/identity-token-broker.js");
const loadStore = () => import("../../dist/identity-token-store.js");
const loadAudit = () => import("../../dist/identity-tool-audit.js");
const loadTool = () => import("../../dist/identity-ado-tools.js");

const WIQL_URL = "https://dev.azure.com/msdata/Database%20Systems/_apis/wit/wiql?api-version=7.1";
const WIQL_BASE = "https://dev.azure.com/msdata/Database%20Systems/_apis/wit/wiql";
const BODY_CANARY = "body-canary-7731";
const WIQL_BODY = JSON.stringify({ query: `SELECT [System.Id] FROM WorkItems WHERE [System.Title] = '${BODY_CANARY}'` });
const KUSTO_URL = "https://sqladhoc.kusto.windows.net/v2/rest/query";
const KUSTO_BODY = JSON.stringify({ db: "Samples", csl: `StormEvents | where X == '${BODY_CANARY}' | take 1` });
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ROOT = "root-1";

test("UX-2 a WIQL POST shows the base URL: real org, project and path, no query", async () => {
    const { identityBaseUrl } = await loadBroker();
    assert.equal(identityBaseUrl(WIQL_URL), WIQL_BASE);
});

test("UX-2 a URL with ?api-version=7.1&sig=x stores no '?' and no 'sig'", async () => {
    const { identityBaseUrl, identityTokenCallContext } = await loadBroker();
    const raw = `${WIQL_BASE}?api-version=7.1&sig=x#frag`;
    const base = identityBaseUrl(raw);
    assert.equal(base, WIQL_BASE);
    const ctx = identityTokenCallContext("ado", { toolName: "ado_rest", httpMethod: "POST", httpPath: new URL(raw).pathname, url: raw },
        { PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "msdata" });
    assert.equal(ctx.baseUrl, WIQL_BASE);
    const { sanitizeIdentityTokenRequestContext } = await loadStore();
    const stored = JSON.stringify(sanitizeIdentityTokenRequestContext({ ...ctx, url: raw }));
    assert.equal(stored.includes("?"), false, stored);
    assert.equal(/sig/i.test(stored), false, stored);
    assert.equal(stored.includes("api-version"), false, stored);
});

test("UX-2 each path segment keeps only safe characters; the rest is percent-encoded; userinfo and other schemes are dropped", async () => {
    const { identityBaseUrl } = await loadBroker();
    assert.equal(identityBaseUrl("https://user:pw@Dev.Azure.com/org/a'b\"c<d>/_apis"), "https://dev.azure.com/org/a%27b%22c%3Cd%3E/_apis");
    assert.equal(identityBaseUrl("https://dev.azure.com/org/x%E2%80%AEy/_apis"), "https://dev.azure.com/org/x%E2%80%AEy/_apis");
    assert.equal(identityBaseUrl("https://dev.azure.com/org/a%2Fb"), "https://dev.azure.com/org/a%2Fb");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "not a url", "", null, 42]) assert.equal(identityBaseUrl(bad), "", String(bad));
});

test("UX-2 an overlong URL is capped at 512 characters and marked with …", async () => {
    const { identityBaseUrl, IDENTITY_BASE_URL_MAX } = await loadBroker();
    assert.equal(IDENTITY_BASE_URL_MAX, 512);
    const long = `https://dev.azure.com/org/${"a".repeat(600)}/_apis?x=1`;
    const base = identityBaseUrl(long);
    assert.equal(base.length, 512);
    assert.ok(base.endsWith("…"));
    assert.ok(!base.includes("?"));
    // A cut never leaves half a percent escape.
    const encoded = identityBaseUrl(`https://dev.azure.com/org/${" ".repeat(300)}x`);
    assert.ok(encoded.length <= 512 && encoded.endsWith("…"));
    assert.ok(!/%[0-9A-F]?…$/.test(encoded), encoded.slice(-6));
    // The store keeps the whole capped value.
    const { sanitizeIdentityTokenRequestContext } = await loadStore();
    assert.equal(sanitizeIdentityTokenRequestContext({ baseUrl: base }).baseUrl, base);
});

test("UX-2 the route template is unchanged and still shown as the masked call", async () => {
    const { identityTokenRouteTemplate, identityTokenCallContext } = await loadBroker();
    assert.deepEqual(identityTokenRouteTemplate("/msdata/Database%20Systems/_apis/wit/wiql?api-version=7.1"),
        { route: "/{organization}/{project}/_apis/wit/wiql" });
    const ctx = identityTokenCallContext("ado", { toolName: "ado_rest", httpMethod: "POST",
        httpPath: "/msdata/Database%20Systems/_apis/wit/wiql", url: WIQL_URL }, { PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "msdata" });
    assert.equal(ctx.maskedCall, "POST /{organization}/{project}/_apis/wit/wiql");
    assert.equal(ctx.baseUrl, WIQL_BASE);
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
    };
}

async function wire() {
    const audit = await loadAudit();
    const tool = await loadTool();
    const auditStore = audit.createMemoryIdentityToolCallStore();
    const store = tokenStore();
    for (const resource of ["ado", "kusto"]) {
        const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
            purpose: "cache", rootSessionId: ROOT, resource, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
        }, "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJ2c28uY29kZSB2c28ud29yayJ9.CANARY-ux2-sig");
        store.tokens.set(store.k(ROOT, resource, OWNER), { envelope, expiresAt: Date.now() + 3_600_000 });
    }
    const env = {
        ...fixtureKeyProviderEnv(),
        PILOTSWARM_IDENTITY_SESSIONS: "1",
        PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "msdata",
        PILOTSWARM_IDENTITY_TOOL_AUDIT: "on",
        PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({
            kusto: { displayName: "Azure Data Explorer", resource: "https://kusto.kusto.windows.net", audiences: ["https://kusto.kusto.windows.net"] },
        }),
    };
    const catalog = {
        identityTokenStore: () => store,
        recordEvents: async () => {},
        getSessionIdentity: async (sessionId) => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, sessionId }),
        identityToolCallStore: () => auditStore,
    };
    const logs = [];
    const fetchImpl = async (input) => {
        const url = String(typeof input === "string" ? input : input?.url ?? input);
        const body = url.startsWith("https://dev.azure.com/") ? { workItems: [] } : [{ FrameType: "DataSetHeader" }];
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const delegation = tool.createIdentityAdoDelegation({ catalog, env, fetch: fetchImpl, log: (m) => logs.push(String(m)) });
    const ctx = () => globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore();
    const tools = [
        { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async (args) => {
            try { const r = await ctx().adoFetch(args.url, { method: args.method, body: args.body, headers: { "content-type": "application/json" } }); return { status: r.status }; }
            catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
        } },
        { name: "kusto_query_native", identityDelegation: "kusto-fetch-v1", handler: async () => {
            try { const r = await ctx().kustoFetch(KUSTO_URL, { method: "POST", body: KUSTO_BODY, headers: { "content-type": "application/json" } }); return { status: r.status }; }
            catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
        } },
    ];
    tool.attachIdentityToolDelegates(tools, delegation);
    const wrap = (t) => {
        assert.equal(typeof t.identityDelegate, "function", `${t.name} has the user-token delegate`);
        return { handler: (args, invocation) => t.identityDelegate(t.handler, ROOT)(args, invocation) };
    };
    return { auditStore, logs, ado: wrap(tools[0]), kusto: wrap(tools[1]) };
}

const inv = { sessionId: ROOT, durableSessionId: ROOT, agent: "" };

test("UX-2 the audit row of a WIQL POST and a Kusto query holds the base URL, no query and no body; no log holds the body", async () => {
    const w = await wire();
    const r1 = await w.ado.handler({ url: WIQL_URL, method: "POST", body: WIQL_BODY }, inv);
    assert.equal(r1.status, 200, JSON.stringify(r1));
    const r2 = await w.kusto.handler({}, inv);
    assert.equal(r2.status, 200, JSON.stringify(r2));
    const rows = w.auditStore.calls;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].baseUrl, WIQL_BASE);
    assert.equal(rows[1].baseUrl, KUSTO_URL);
    const dump = JSON.stringify([rows, w.logs]);
    assert.equal(dump.includes(BODY_CANARY), false, "no body in the audit row or the logs");
    assert.equal(dump.includes("?"), false, "no query in the audit row or the logs");
    assert.equal(dump.includes("api-version"), false);
});

test("UX-2 the broker's card input from a WIQL POST carries the URL but never the body; the card holds the base URL only", async () => {
    const tool = await loadTool();
    const { identityTokenCallContext } = await loadBroker();
    const asked = [];
    const broker = { async getToken(req) { asked.push(req); return { token: "t", expiresAt: Date.now() + 60_000, lease: null }; }, async assertCurrent() {} };
    const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_SESSIONS: "1", PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "msdata" };
    const adoFetch = tool.createIdentityAdoFetch({ broker, env, organization: "msdata",
        resolveIdentity: async () => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject }),
        fetch: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), log: () => {} })(inv);
    await adoFetch(WIQL_URL, { method: "POST", body: WIQL_BODY, headers: { "content-type": "application/json" } });
    assert.equal(asked.length, 1);
    assert.equal(JSON.stringify(asked[0]).includes(BODY_CANARY), false, "the body never reaches the broker");
    const card = identityTokenCallContext(asked[0].resourceKey, asked[0].call, env);
    assert.equal(card.baseUrl, WIQL_BASE);
    const text = JSON.stringify(card);
    assert.equal(text.includes(BODY_CANARY) || text.includes("?") || text.includes("$top"), false, text);
});
