/**
 * Identity sessions — a marked Kusto tool acts as the owner.
 *
 * A statically registered tool with identityDelegation "user-fetch-v1" runs in a Run-as-me session through the
 * worker's trusted delegate. Its identity tool context carries kustoFetch: one read-only query POST to an allowed
 * Kusto host with the owner's delegated token. Every refusal is coded, fails closed and sends nothing; there is no
 * fallback to the cluster identity. The token and the query text never reach an error or a log.
 *
 * Run: node --test test/unit/identity-kusto-tool.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

const loadTool = () => import("../../dist/identity-ado-tools.js");
const loadSessions = () => import("../../dist/identity-sessions.js");
const loadBroker = () => import("../../dist/identity-token-broker.js");
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.kusto-canary.sig";
const SECRET_QUERY = "StormEvents | where Secret == 'q-canary-7731' | take 5";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const KUSTO_RESOURCES = JSON.stringify({
    kusto: { displayName: "Azure Data Explorer", resource: "https://kusto.kusto.windows.net", audiences: ["https://kusto.kusto.windows.net"] },
});
const ENV = Object.freeze({
    ...fixtureKeyProviderEnv(),
    PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "contoso",
    PILOTSWARM_IDENTITY_TOKEN_RESOURCES: KUSTO_RESOURCES,
});
const URL_V2 = "https://help.kusto.windows.net/v2/rest/query";
const BODY = JSON.stringify({ db: "Samples", csl: SECRET_QUERY, properties: { Options: { servertimeout: "00:01:00" } } });
const POST = (extra = {}) => ({ method: "POST", body: BODY, headers: { "content-type": "application/json" }, ...extra });
const FRAMES = [{ FrameType: "DataSetHeader" }, { FrameType: "DataTable", TableKind: "PrimaryResult", Columns: [{ ColumnName: "n", ColumnType: "long" }], Rows: [[1]] }];

function setup({ broker, respond } = {}) {
    const calls = { broker: [], fetch: [], checks: [] };
    const fakeBroker = broker ?? {
        async getToken(req) { calls.broker.push(req); return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; },
        async assertCurrent(lease) { calls.checks.push(lease); },
    };
    const fakeFetch = async (url, init) => {
        calls.fetch.push({ url: String(url), headers: new Headers(init?.headers), method: init?.method, body: init?.body, redirect: init?.redirect });
        return respond ? respond() : new Response(JSON.stringify(FRAMES), { status: 200, headers: { "content-type": "application/json" } });
    };
    const resolveIdentity = async (sessionId) => (sessionId === "child-1" || sessionId === "root-1"
        ? { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject }
        : { mode: "managed", rootSessionId: sessionId, provider: null, subject: null });
    return { calls, fakeBroker, fakeFetch, resolveIdentity };
}

async function kustoFetchFor(s, { env = ENV, log = () => {}, session = "child-1" } = {}) {
    const { createIdentityKustoFetch } = await loadTool();
    return createIdentityKustoFetch({ broker: s.fakeBroker, resolveIdentity: s.resolveIdentity, env, fetch: s.fakeFetch, log, toolName: "kusto_query_native" })(
        { durableSessionId: session });
}

async function rejectsWith(promise, code) {
    let err;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, `expected ${code}`);
    assert.equal(err.code, code);
    assert.match(err.message, new RegExp(`^${code}: `));
    assert.ok(!err.message.includes(CANARY) && !err.message.includes("q-canary-7731"), "no token or query text in the error");
    return err;
}

test("KQ-01 an allowed query is one POST to the allowed host with only the owner's Bearer", async () => {
    const s = setup();
    const logs = [];
    const kustoFetch = await kustoFetchFor(s, { log: (m) => logs.push(m) });
    const res = await kustoFetch(URL_V2, POST({ headers: { authorization: "Bearer caller", cookie: "c=1", "x-ms-client-request-id": "rid-1" } }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), FRAMES);
    assert.equal(s.calls.fetch.length, 1);
    const sent = s.calls.fetch[0];
    assert.equal(sent.url, URL_V2);
    assert.equal(sent.method, "POST");
    assert.equal(sent.redirect, "error");
    assert.equal(sent.headers.get("authorization"), `Bearer ${CANARY}`);
    assert.equal(sent.headers.get("cookie"), null);
    assert.equal(sent.headers.get("x-ms-client-request-id"), "rid-1");
    assert.deepEqual(JSON.parse(sent.body), JSON.parse(BODY));
    assert.equal(s.calls.broker.length, 1);
    const req = s.calls.broker[0];
    assert.equal(req.resourceKey, "kusto");
    assert.equal(req.action, "Run a Kusto query as you (kusto POST)");
    assert.deepEqual(req.call, { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v2/rest/query" });
    assert.deepEqual(req.owner, OWNER);
    assert.equal(s.calls.checks.length, 1, "the generation check ran");
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[identity\] kusto identity=user-delegated session=child-1 status=200$/);
    // v1 path is allowed too.
    await kustoFetch("https://help.kusto.windows.net/v1/rest/query", POST());
    assert.equal(s.calls.fetch.length, 2);
});

test("KQ-02 URL refusals: http, other host, lookalike, userinfo, port, query string; nothing is asked or sent", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    for (const url of [
        "http://help.kusto.windows.net/v2/rest/query",
        "https://evil.example.com/v2/rest/query",
        "https://help.kusto.windows.net.evil.com/v2/rest/query",
        "https://kusto.windows.net/v2/rest/query",
        "https://help.evilkusto.windows.net/v2/rest/query",
        "https://user:pw@help.kusto.windows.net/v2/rest/query",
        "https://help.kusto.windows.net:8443/v2/rest/query",
        "not a url",
    ]) await rejectsWith(kustoFetch(url, POST()), "IDENTITY_KUSTO_HOST_INVALID");
    await rejectsWith(kustoFetch(`${URL_V2}?x=1`, POST()), "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
});

test("KQ-03 the configured host suffixes decide the hosts; a bad setting refuses every host", async () => {
    const s = setup();
    const custom = await kustoFetchFor(s, { env: { ...ENV, PILOTSWARM_IDENTITY_KUSTO_HOST_SUFFIXES: ".kusto.contoso.net" } });
    await rejectsWith(custom(URL_V2, POST()), "IDENTITY_KUSTO_HOST_INVALID");
    await custom("https://c1.kusto.contoso.net/v2/rest/query", POST());
    assert.equal(s.calls.fetch.length, 1);
    for (const bad of ["kusto.windows.net", ".net", "*.kusto.windows.net", ".kusto..net"]) {
        const f = await kustoFetchFor(s, { env: { ...ENV, PILOTSWARM_IDENTITY_KUSTO_HOST_SUFFIXES: bad } });
        await rejectsWith(f(URL_V2, POST()), "IDENTITY_KUSTO_HOST_INVALID");
    }
    assert.equal(s.calls.fetch.length, 1);
});

test("KQ-04 method, path, management commands, body shape and override headers are refused before the broker", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    const big = JSON.stringify({ db: "d", csl: `T | where x == '${"a".repeat(70_000)}'` });
    const cases = [
        [URL_V2, { method: "GET" }],
        [URL_V2, { body: BODY }],
        ["https://help.kusto.windows.net/v1/rest/mgmt", POST()],
        ["https://help.kusto.windows.net/v2/rest/query/x", POST()],
        ["https://help.kusto.windows.net/v2/rest/QUERY", POST()],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: ".drop table T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "  \n\t.drop table T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "// a comment\n  // another\r\n.set-or-replace T <| X" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "\uFEFF.show tables" }) })],
        [URL_V2, POST({ body: big })],
        [URL_V2, POST({ body: JSON.stringify({ csl: "T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "", csl: "T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: 1, csl: "T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "T", extra: 1 }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "T", properties: [] }) })],
        [URL_V2, POST({ body: "[1]" })],
        [URL_V2, POST({ body: "not json" })],
        [URL_V2, POST({ body: undefined })],
        [URL_V2, POST({ headers: { "X-HTTP-Method-Override": "DELETE" } })],
    ];
    for (const [url, init] of cases) await rejectsWith(kustoFetch(url, init), "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
    // A query that only mentions a dot later is fine.
    await kustoFetch(URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "// c\nT | where name == '.drop'" }) }));
    assert.equal(s.calls.fetch.length, 1);
});

test("KQ-05 non-user tree, unconfigured kusto resource and a caller abort send nothing", async () => {
    const s = setup();
    await rejectsWith((await kustoFetchFor(s, { session: "managed-1" }))(URL_V2, POST()), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
    const noKusto = { ...ENV };
    delete noKusto.PILOTSWARM_IDENTITY_TOKEN_RESOURCES;
    await rejectsWith((await kustoFetchFor(s, { env: noKusto }))(URL_V2, POST()), "IDENTITY_TOKEN_RESOURCE_UNKNOWN");
    const ac = new AbortController();
    ac.abort();
    await rejectsWith((await kustoFetchFor(s))(URL_V2, POST({ signal: ac.signal })), "IDENTITY_KUSTO_REQUEST_FAILED");
    assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
});

test("KQ-06 a broker refusal, an expired token or a revoked lease sends nothing", async () => {
    const refused = setup({ broker: { async getToken() { throw Object.assign(new Error(CANARY), { code: "IDENTITY_TOKEN_APPROVAL_DENIED" }); }, async assertCurrent() {} } });
    await rejectsWith((await kustoFetchFor(refused))(URL_V2, POST()), "IDENTITY_TOKEN_APPROVAL_DENIED");
    assert.equal(refused.calls.fetch.length, 0);

    const expired = setup({ broker: { async getToken() { return { token: CANARY, expiresAt: Date.now() - 1, lease: {} }; }, async assertCurrent() {} } });
    await rejectsWith((await kustoFetchFor(expired))(URL_V2, POST()), "IDENTITY_SIGNIN_EXPIRED");
    assert.equal(expired.calls.fetch.length, 0);

    const revoked = setup({ broker: {
        async getToken() { return { token: CANARY, expiresAt: Date.now() + 60_000, lease: {} }; },
        async assertCurrent() { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); },
    } });
    await rejectsWith((await kustoFetchFor(revoked))(URL_V2, POST()), "IDENTITY_TOKEN_REVOKED");
    assert.equal(revoked.calls.fetch.length, 0);

    const noCheck = setup({ broker: { async getToken() { return { token: CANARY, expiresAt: Date.now() + 60_000, lease: {} }; } } });
    await rejectsWith((await kustoFetchFor(noCheck))(URL_V2, POST()), "IDENTITY_TOKEN_UNAVAILABLE");
    assert.equal(noCheck.calls.fetch.length, 0);
});

test("KQ-07 an oversized response is refused with a coded error (declared and streamed)", async () => {
    const declared = setup({ respond: () => new Response("x", { status: 200, headers: { "content-length": String(17 * 1_048_576) } }) });
    await rejectsWith((await kustoFetchFor(declared))(URL_V2, POST()), "IDENTITY_KUSTO_RESPONSE_TOO_LARGE");
    const chunk = new Uint8Array(1_048_576);
    const streamed = setup({ respond: () => {
        let n = 0;
        return new Response(new ReadableStream({ pull(c) { if (n++ < 20) c.enqueue(chunk); else c.close(); } }), { status: 200 });
    } });
    await rejectsWith((await kustoFetchFor(streamed))(URL_V2, POST()), "IDENTITY_KUSTO_RESPONSE_TOO_LARGE");
    const failed = setup({ respond: () => { throw new Error(`network ${CANARY}`); } });
    await rejectsWith((await kustoFetchFor(failed))(URL_V2, POST()), "IDENTITY_KUSTO_REQUEST_FAILED");
});

test("KQ-08 at most 30 queries a minute per session", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    for (let i = 0; i < 30; i++) await kustoFetch(URL_V2, POST());
    await rejectsWith(kustoFetch(URL_V2, POST()), "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.equal(s.calls.fetch.length, 30);
    assert.equal(s.calls.broker.length, 30);
});

test("KQ-09 the approval prompt shows the literal Kusto route, never a guessed ADO template", async () => {
    const { identityTokenCallContext } = await loadBroker();
    const ctx = identityTokenCallContext("kusto", { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v2/rest/query" }, ENV);
    assert.equal(ctx.maskedCall, "POST /v2/rest/query");
    const other = identityTokenCallContext("kusto", { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v1/rest/mgmt" }, ENV);
    assert.ok(!/mgmt|\{organization\}/.test(other.maskedCall), other.maskedCall);
    const ado = identityTokenCallContext("ado", { toolName: "ado_rest", httpMethod: "GET", httpPath: "/contoso/_apis/connectionData" }, ENV);
    assert.equal(ado.maskedCall, "GET /{organization}/_apis/connectionData");
});

test("KQ-10 a marked tool becomes an owner-token tool, runs through the delegate, and ado_rest is unchanged", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    assert.equal(mod.IDENTITY_USER_FETCH_DELEGATION, "user-fetch-v1");
    const s = setup();
    const kustoFor = mod.createIdentityKustoFetch({ broker: s.fakeBroker, resolveIdentity: s.resolveIdentity, env: ENV, fetch: s.fakeFetch, log: () => {} });
    const storage = mod.identityToolContextStorage();
    const seen = [];
    const delegate = (handler, durableSessionId) => async (args, inv) =>
        storage.run(Object.freeze({ mode: "user", adoFetch: async () => { throw new Error("no ado"); }, kustoFetch: kustoFor({ ...inv, durableSessionId }) }),
            () => handler(args, inv));
    sessions.trustIdentityToolDelegate(delegate);
    const mi = [];
    const kustoTool = {
        name: "kusto_query_native_test",
        identityDelegation: "user-fetch-v1",
        handler: async () => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            seen.push(ctx ? Object.keys(ctx).sort().join(",") : "none");
            if (!ctx) { mi.push(1); return "cluster identity"; }
            const res = await ctx.kustoFetch(URL_V2, POST());
            return { status: res.status };
        },
    };
    const unmarked = { name: "kusto_unmarked_test", handler: async () => "ran" };
    const ado = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => "ado" };
    assert.equal(mod.attachIdentityToolDelegates([kustoTool, unmarked, ado], { delegate }), 2);
    assert.equal(kustoTool.identityDelegate, delegate);
    assert.equal(unmarked.identityDelegate, undefined);
    assert.equal(ado.identityDelegate, delegate);
    assert.deepEqual([...sessions.IDENTITY_OWNER_TOKEN_TOOLS], ["ado_rest"], "the pinned list is unchanged");
    assert.ok(sessions.isIdentityOwnerTokenTool("kusto_query_native_test"));
    assert.ok(sessions.isIdentitySessionToolAllowed("kusto_query_native_test"));
    assert.ok(!sessions.isIdentitySessionToolAllowed("kusto_unmarked_test"));
    assert.ok(sessions.identityToolActsAsSessionUser(kustoTool));
    assert.ok(!sessions.identityToolActsAsSessionUser({ name: "kusto_query_native_test" }));

    const [guarded, guardedUnmarked] = sessions.guardIdentitySessionToolHandlers([kustoTool, unmarked], { durableSessionId: "child-1" });
    assert.deepEqual(await guarded.handler({}, { sessionId: "sdk" }), { status: 200 });
    assert.deepEqual(seen, ["adoFetch,kustoFetch,mode"]);
    assert.equal(s.calls.fetch.length, 1);
    assert.equal(mi.length, 0, "never the cluster identity");
    const refusedUnmarked = await guardedUnmarked.handler({}, { sessionId: "sdk" });
    assert.match(JSON.stringify(refusedUnmarked), /IDENTITY_|not available|Run-as-me/i);

    // A marked tool without a delegation is still an owner-token tool, and the guard refuses it without running it.
    const noDelegate = { name: "kusto_nodelegate_test", identityDelegation: "user-fetch-v1", handler: async () => { mi.push(2); return "ran"; } };
    assert.equal(mod.attachIdentityToolDelegates([noDelegate], null), 0);
    assert.ok(sessions.isIdentityOwnerTokenTool("kusto_nodelegate_test"));
    const [g2] = sessions.guardIdentitySessionToolHandlers([noDelegate], { durableSessionId: "child-1" });
    const r2 = await g2.handler({}, { sessionId: "sdk" });
    assert.notEqual(r2, "ran");
    assert.equal(mi.length, 0);

    // A marker cannot promote a tool the guard handles another way.
    const facts = { name: "store_fact", identityDelegation: "user-fetch-v1", handler: async () => "x" };
    mod.attachIdentityToolDelegates([facts], { delegate });
    assert.equal(facts.identityDelegate, undefined);
    assert.ok(!sessions.isIdentityOwnerTokenTool("store_fact"));

    // Regular session: the guard leaves the handler alone and no broker or context is used.
    const before = s.calls.broker.length;
    const r3 = await kustoTool.handler({}, {});
    assert.equal(r3, "cluster identity");
    assert.equal(s.calls.broker.length, before);
});

test("KQ-11 the token and the query text never reach a log", async () => {
    const lines = [];
    const saved = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) { saved[m] = console[m]; console[m] = (...a) => lines.push(a.join(" ")); }
    try {
        const s = setup();
        const logs = [];
        const kustoFetch = await kustoFetchFor(s, { log: (m) => logs.push(m) });
        await kustoFetch(URL_V2, POST());
        await kustoFetch(URL_V2, POST({ body: JSON.stringify({ db: "d", csl: ".drop q-canary-7731" }) })).catch(() => {});
        const all = [...lines, ...logs].join("\n");
        assert.ok(!all.includes(CANARY));
        assert.ok(!all.includes("q-canary-7731"));
        assert.ok(!all.includes("help.kusto"));
    } finally { Object.assign(console, saved); }
});
