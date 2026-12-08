/**
 * Identity sessions — a marked Kusto tool acts as the owner.
 *
 * A statically registered tool with identityDelegation "kusto-fetch-v1" runs in a Run-as-me session through the
 * worker's Kusto delegate. Its identity tool context carries only kustoFetch: one read-only query POST to the one
 * allowed Kusto host, with the ADX safety options forced on, with the owner's delegated token. Every refusal is coded, fails closed and sends nothing; there is no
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
const URL_V2 = "https://sqladhoc.kusto.windows.net/v2/rest/query";
const URL_MGMT = "https://sqladhoc.kusto.windows.net/v1/rest/mgmt";
const BODY = JSON.stringify({ db: "Samples", csl: SECRET_QUERY, properties: { Options: { servertimeout: "00:01:00" } } });
const POST = (extra = {}) => ({ method: "POST", body: BODY, headers: { "content-type": "application/json" }, ...extra });
const SAFETY = Object.freeze({
    request_readonly: true,
    request_readonly_hardline: true,
    request_callout_disabled: true,
    request_impersonation_disabled: true,
    request_remote_entities_disabled: true,
    request_external_data_disabled: true,
});
const withOptions = (Options) => JSON.stringify({ db: "Samples", csl: "T | take 1", properties: { Options } });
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
    assert.deepEqual(JSON.parse(sent.body), { db: "Samples", csl: SECRET_QUERY, properties: { Options: { servertimeout: "00:01:00", ...SAFETY } } });
    assert.equal(s.calls.broker.length, 1);
    const req = s.calls.broker[0];
    assert.equal(req.resourceKey, "kusto");
    assert.equal(req.action, "Run a Kusto query as you (kusto POST)");
    assert.deepEqual(req.call, { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v2/rest/query", url: URL_V2 });
    assert.deepEqual(req.owner, OWNER);
    assert.equal(s.calls.checks.length, 1, "the generation check ran");
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[identity\] kusto identity=user-delegated session=child-1 status=200$/);
    // v1 path is allowed too.
    await kustoFetch("https://sqladhoc.kusto.windows.net/v1/rest/query", POST());
    assert.equal(s.calls.fetch.length, 2);
});

test("KQ-02 URL refusals: http, other host, lookalike, userinfo, port, query string; nothing is asked or sent", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    for (const url of [
        "http://sqladhoc.kusto.windows.net/v2/rest/query",
        "https://evil.example.com/v2/rest/query",
        "https://sqladhoc.kusto.windows.net.evil.com/v2/rest/query",
        "https://kusto.windows.net/v2/rest/query",
        "https://sqladhoc.evilkusto.windows.net/v2/rest/query",
        "https://user:pw@sqladhoc.kusto.windows.net/v2/rest/query",
        "https://sqladhoc.kusto.windows.net:8443/v2/rest/query",
        "https://sqladhoc.kusto.windows.net:443/v2/rest/query",
        "https://sqladhoc.kusto.windows.net./v2/rest/query",
        "https://help.kusto.windows.net/v2/rest/query",
        "https://icmcluster.centralus.kusto.windows.net/v2/rest/query",
        "https://sqladhoc.westus.kusto.windows.net/v2/rest/query",
        "https://x.sqladhoc.kusto.windows.net/v2/rest/query",
        "https://sqladhoc.kusto.windows.net@evil.com/v2/rest/query",
        "not a url",
    ]) await rejectsWith(kustoFetch(url, POST()), "IDENTITY_KUSTO_HOST_INVALID");
    await rejectsWith(kustoFetch(`${URL_V2}?x=1`, POST()), "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
});

test("KQ-03 the Kusto host allowlist is exactly one hardcoded host; no setting widens it", async () => {
    const mod = await loadTool();
    assert.deepEqual([...mod.IDENTITY_KUSTO_ALLOWED_HOSTS], ["sqladhoc.kusto.windows.net"]);
    assert.ok(Object.isFrozen(mod.IDENTITY_KUSTO_ALLOWED_HOSTS));
    assert.equal(mod.identityKustoHostSuffixes, undefined, "the suffix rule is gone");
    assert.equal(mod.IDENTITY_KUSTO_HOST_SUFFIXES_ENV, undefined);
    const s = setup();
    // Mixed case is the same host.
    await (await kustoFetchFor(s))("https://SQLADHOC.Kusto.Windows.NET/v2/rest/query", POST());
    assert.equal(s.calls.fetch.length, 1);
    // An environment setting cannot add a host or a suffix.
    const widened = await kustoFetchFor(s, { env: { ...ENV, PILOTSWARM_IDENTITY_KUSTO_HOST_SUFFIXES: ".kusto.windows.net", PILOTSWARM_IDENTITY_KUSTO_HOSTS: "help.kusto.windows.net" } });
    await rejectsWith(widened("https://help.kusto.windows.net/v2/rest/query", POST()), "IDENTITY_KUSTO_HOST_INVALID");
    assert.equal(s.calls.fetch.length, 1);
    assert.equal(s.calls.broker.length, 1);
});

test("KQ-12 the ADX safety options are forced on; a weaker value, unknown option or Parameters is refused", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    // No properties: the safety options are still sent.
    await kustoFetch(URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "T" }) }));
    assert.deepEqual(JSON.parse(s.calls.fetch[0].body), { db: "d", csl: "T", properties: { Options: { ...SAFETY } } });
    // Explicit true and the allowed options pass.
    await kustoFetch(URL_V2, POST({ body: withOptions({ request_readonly: true, truncationmaxrecords: 500, truncationmaxsize: 1048576, servertimeout: "00:05:00" }) }));
    assert.deepEqual(JSON.parse(s.calls.fetch[1].body).properties.Options,
        { truncationmaxrecords: 500, truncationmaxsize: 1048576, servertimeout: "00:05:00", ...SAFETY });
    const refused = [
        ...Object.keys(SAFETY).flatMap((key) => [withOptions({ [key]: false }), withOptions({ [key]: "true" }), withOptions({ [key]: null })]),
        withOptions({ servertimeout: "00:05:01" }),
        withOptions({ servertimeout: "01:00:00" }),
        withOptions({ servertimeout: "1.00:00:00" }),
        withOptions({ servertimeout: 300 }),
        withOptions({ servertimeout: "00:00:00" }),
        withOptions({ notruncation: true }),
        withOptions({ query_results_cache_max_age: "1d" }),
        withOptions({ request_sandboxed_execution_disabled: false }),
        withOptions({ truncationmaxrecords: -1 }),
        withOptions({ truncationmaxrecords: "5" }),
        withOptions({ truncationmaxsize: 1.5 }),
        withOptions([]),
        JSON.stringify({ db: "d", csl: "T", properties: { Parameters: { x: "1" } } }),
        JSON.stringify({ db: "d", csl: "T", properties: { Options: {}, ClientRequestId: "x" } }),
        '{"db":"d","csl":"T","properties":{"Options":{"__proto__":{"request_readonly":false}}}}',
    ];
    for (const body of refused) await rejectsWith(kustoFetch(URL_V2, POST({ body })), "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.equal(s.calls.fetch.length, 2);
    assert.equal(s.calls.broker.length, 2, "refused before the broker");
});

test("KQ-13 a token that expires while the dispatch check runs is not sent", async () => {
    const s = setup({ broker: {
        async getToken() { return { token: CANARY, expiresAt: Date.now() + 40, lease: {} }; },
        async assertCurrent() { await new Promise((resolve) => setTimeout(resolve, 80)); },
    } });
    await rejectsWith((await kustoFetchFor(s))(URL_V2, POST()), "IDENTITY_SIGNIN_EXPIRED");
    assert.equal(s.calls.fetch.length, 0);
});

test("KQ-14 the kusto token resource is pinned to the ADX resource and its audiences", async () => {
    const { resolveIdentityTokenResources } = await import("../../dist/identity-token-resources.js");
    const env = (kusto) => ({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ kusto }) });
    const ok = resolveIdentityTokenResources(env({ resource: "https://kusto.kusto.windows.net",
        audiences: ["https://kusto.kusto.windows.net", "2746ea77-4702-4b45-80ca-3c97e680e8b7"] }));
    assert.equal(ok.kusto.resource, "https://kusto.kusto.windows.net");
    assert.ok(resolveIdentityTokenResources(env({ resource: "https://kusto.kusto.windows.net" })).kusto);
    for (const bad of [
        { resource: "https://help.kusto.windows.net" },
        { resource: "https://management.azure.com" },
        { resource: "2746ea77-4702-4b45-80ca-3c97e680e8b7" },
        { resource: "https://kusto.kusto.windows.net", audiences: ["https://kusto.kusto.windows.net", "https://management.azure.com"] },
        { resource: "https://kusto.kusto.windows.net", audiences: ["00000003-0000-0000-c000-000000000000"] },
    ]) {
        assert.throws(() => resolveIdentityTokenResources(env(bad)), (e) => e?.code === "IDENTITY_TOKEN_RESOURCE_INVALID", JSON.stringify(bad));
    }
    // Another key is not pinned by this rule.
    assert.ok(resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ widgets: { resource: "api://widgets" } }) }).widgets);
});

test("KQ-04 method, path, management commands, body shape and override headers are refused before the broker", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    const big = JSON.stringify({ db: "d", csl: `T | where x == '${"a".repeat(70_000)}'` });
    const cases = [
        [URL_V2, { method: "GET" }],
        [URL_V2, { body: BODY }],
        [URL_MGMT, POST()],
        ["https://sqladhoc.kusto.windows.net/v2/rest/query/x", POST()],
        ["https://sqladhoc.kusto.windows.net/v2/rest/QUERY", POST()],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: ".drop table T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "  \n\t.drop table T" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "// a comment\n  // another\r\n.set-or-replace T <| X" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: "\uFEFF.show tables" }) })],
        [URL_V2, POST({ body: JSON.stringify({ db: "d", csl: ".show tables" }) })],
        [URL_MGMT, POST({ body: JSON.stringify({ db: "d", csl: ".showtables" }) })],
        [URL_MGMT, POST({ body: JSON.stringify({ db: "d", csl: ".show-or-drop T" }) })],
        [URL_MGMT + "?x=1", POST({ body: JSON.stringify({ db: "d", csl: ".show tables" }) })],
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

test("KQ-04S a .show command (first token, any case) goes to /v1/rest/mgmt with the owner's token; other \".\" commands send nothing", async () => {
    const s = setup();
    const kustoFetch = await kustoFetchFor(s);
    const show = (csl) => POST({ body: JSON.stringify({ db: "Samples", csl }) });
    for (const csl of [".show tables", ".show database Samples schema", "  .SHOW tables", "// find tables\n.Show tables"]) {
        await kustoFetch(URL_MGMT, show(csl));
        const sent = s.calls.fetch.at(-1);
        assert.equal(sent.url, URL_MGMT);
        assert.equal(sent.method, "POST");
        assert.equal(sent.headers.get("authorization"), `Bearer ${CANARY}`);
        const body = JSON.parse(sent.body);
        assert.equal(body.csl, csl);
        assert.deepEqual(body.properties.Options, SAFETY, "the read-only options ride on .show too");
    }
    assert.equal(s.calls.fetch.length, 4);
    assert.equal(s.calls.broker.length, 4);

    const refused = setup();
    const refusedFetch = await kustoFetchFor(refused);
    for (const csl of [".drop table T", ".set-or-append T <| print 1", ".execute database script <| .drop table T",
        ".create table T (a:int)", ".alter table T policy caching hot = 1d", ".append T <| print 1", ".set T <| print 1"]) {
        for (const url of [URL_MGMT, URL_V2]) {
            const err = await rejectsWith(refusedFetch(url, show(csl)), "IDENTITY_TOOL_NOT_SUPPORTED");
            assert.match(err.message, /only \.show commands/);
            assert.match(err.message, /To find a table's columns, run the query `<Table> \| getschema`/);
        }
    }
    // A .show to a host outside the allowed list is refused before the broker.
    await rejectsWith(refusedFetch("https://evil.kusto.windows.net/v1/rest/mgmt", show(".show tables")), "IDENTITY_KUSTO_HOST_INVALID");
    assert.equal(refused.calls.broker.length + refused.calls.fetch.length, 0);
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
    await rejectsWith(kustoFetch(URL_V2, POST()), "IDENTITY_RATE_LIMITED");
    assert.equal(s.calls.fetch.length, 30);
    assert.equal(s.calls.broker.length, 30);
});

test("KQ-09 the approval prompt shows the literal Kusto route, never a guessed ADO template", async () => {
    const { identityTokenCallContext } = await loadBroker();
    const ctx = identityTokenCallContext("kusto", { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v2/rest/query" }, ENV);
    assert.equal(ctx.maskedCall, "POST /v2/rest/query");
    const mgmt = identityTokenCallContext("kusto", { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v1/rest/mgmt" }, ENV);
    assert.equal(mgmt.maskedCall, "POST /v1/rest/mgmt");
    const other = identityTokenCallContext("kusto", { toolName: "kusto_query_native", httpMethod: "POST", httpPath: "/v1/rest/other" }, ENV);
    assert.ok(!/other|\{organization\}/.test(other.maskedCall), other.maskedCall);
    const ado = identityTokenCallContext("ado", { toolName: "ado_rest", httpMethod: "GET", httpPath: "/contoso/_apis/connectionData" }, ENV);
    assert.equal(ado.maskedCall, "GET /{organization}/_apis/connectionData");
});

test("KQ-10 a kusto-marked tool gets only the Kusto delegate; ado_rest gets only the ADO delegate", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    assert.equal(mod.IDENTITY_KUSTO_FETCH_DELEGATION, "kusto-fetch-v1");
    assert.equal(mod.IDENTITY_USER_FETCH_DELEGATION, undefined, "the generic user-fetch marker is gone");
    const s = setup();
    const kustoFor = mod.createIdentityKustoFetch({ broker: s.fakeBroker, resolveIdentity: s.resolveIdentity, env: ENV, fetch: s.fakeFetch, log: () => {} });
    const storage = mod.identityToolContextStorage();
    const seen = [];
    const kustoDelegate = (handler, durableSessionId) => async (args, inv) =>
        storage.run(Object.freeze({ mode: "user", kustoFetch: kustoFor({ ...inv, durableSessionId }) }), () => handler(args, inv));
    const adoDelegate = (handler) => async (args, inv) =>
        storage.run(Object.freeze({ mode: "user", adoFetch: async () => { throw new Error("no ado"); } }), () => handler(args, inv));
    sessions.trustIdentityToolDelegate(kustoDelegate, "kusto-fetch-v1");
    sessions.trustIdentityToolDelegate(adoDelegate, "ado-fetch-v1");
    const delegation = { delegate: adoDelegate, kustoDelegate };
    const mi = [];
    const kustoTool = {
        name: "kusto_query_native_test",
        identityDelegation: "kusto-fetch-v1",
        handler: async () => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            seen.push(ctx ? Object.keys(ctx).sort().join(",") : "none");
            if (!ctx) { mi.push(1); return "cluster identity"; }
            const res = await ctx.kustoFetch(URL_V2, POST());
            return { status: res.status };
        },
    };
    const unmarked = { name: "kusto_unmarked_test", handler: async () => "ran" };
    const legacy = { name: "kusto_legacy_test", identityDelegation: "user-fetch-v1", handler: async () => "ran" };
    const ado = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => "ado" };
    assert.equal(mod.attachIdentityToolDelegates([kustoTool, unmarked, legacy, ado], delegation), 2);
    assert.equal(kustoTool.identityDelegate, kustoDelegate);
    assert.equal(unmarked.identityDelegate, undefined);
    assert.equal(legacy.identityDelegate, undefined);
    assert.ok(!sessions.isIdentityOwnerTokenTool("kusto_legacy_test"));
    assert.equal(ado.identityDelegate, adoDelegate);
    assert.deepEqual([...sessions.IDENTITY_OWNER_TOKEN_TOOLS], ["ado_rest"], "the pinned list is unchanged");
    assert.ok(sessions.isIdentityOwnerTokenTool("kusto_query_native_test"));
    const policy = await import("../../dist/identity-tool-policy.js");
    assert.equal(policy.toolCredentialClass("kusto_query_native_test"), "delegated");
    assert.equal(policy.toolCredentialClass("kusto_unmarked_test"), "stamp", "an unmarked app tool is stamp");
    assert.ok(sessions.identityToolActsAsSessionUser(kustoTool));
    assert.ok(!sessions.identityToolActsAsSessionUser({ name: "kusto_query_native_test" }));

    const [guarded, guardedUnmarked] = sessions.guardIdentitySessionToolHandlers([kustoTool, unmarked], { durableSessionId: "child-1" });
    assert.deepEqual(await guarded.handler({}, { sessionId: "sdk" }), { status: 200 });
    assert.deepEqual(seen, ["kustoFetch,mode"]);
    assert.equal(s.calls.fetch.length, 1);
    assert.equal(mi.length, 0, "never the cluster identity");
    const refusedUnmarked = await guardedUnmarked.handler({}, { sessionId: "sdk" });
    assert.match(JSON.stringify(refusedUnmarked), /IDENTITY_|not available|Run-as-me/i);

    // The kusto marker on ado_rest's name gets nothing; ado_rest with the kusto marker cannot take the Kusto delegate.
    const fakeAdo = { name: "ado_rest", identityDelegation: "kusto-fetch-v1", handler: async () => "x" };
    assert.equal(mod.attachIdentityToolDelegates([fakeAdo], delegation), 0);
    assert.equal(fakeAdo.identityDelegate, undefined);
    // A delegate of the other kind is refused by the guard.
    const swapped = { ...kustoTool, name: "kusto_query_native_test", identityDelegate: adoDelegate };
    const [gs] = sessions.guardIdentitySessionToolHandlers([swapped], { durableSessionId: "child-1" });
    assert.notDeepEqual(await gs.handler({}, { sessionId: "sdk" }), { status: 200 });
    assert.equal(seen.length, 1, "the handler did not run");
    // A second registration of the same reserved name in one batch gets nothing.
    const first = { name: "kusto_dup_test", identityDelegation: "kusto-fetch-v1", handler: async () => "a" };
    const second = { name: "kusto_dup_test", identityDelegation: "kusto-fetch-v1", handler: async () => "b" };
    const ado2 = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => "c" };
    const ado3 = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => "d" };
    assert.equal(mod.attachIdentityToolDelegates([first, second, ado2, ado3], delegation), 2);
    assert.equal(first.identityDelegate, kustoDelegate);
    assert.equal(second.identityDelegate, undefined);
    assert.equal(ado2.identityDelegate, adoDelegate);
    assert.equal(ado3.identityDelegate, undefined);

    // A marked tool without a delegation is still an owner-token tool, and the guard refuses it without running it.
    const noDelegate = { name: "kusto_nodelegate_test", identityDelegation: "kusto-fetch-v1", handler: async () => { mi.push(2); return "ran"; } };
    assert.equal(mod.attachIdentityToolDelegates([noDelegate], null), 0);
    assert.ok(sessions.isIdentityOwnerTokenTool("kusto_nodelegate_test"));
    const [g2] = sessions.guardIdentitySessionToolHandlers([noDelegate], { durableSessionId: "child-1" });
    const r2 = await g2.handler({}, { sessionId: "sdk" });
    assert.notEqual(r2, "ran");
    assert.equal(mi.length, 0);

    // A marker cannot promote a tool the guard handles another way.
    const facts = { name: "store_fact", identityDelegation: "kusto-fetch-v1", handler: async () => "x" };
    mod.attachIdentityToolDelegates([facts], delegation);
    assert.equal(facts.identityDelegate, undefined);
    assert.ok(!sessions.isIdentityOwnerTokenTool("store_fact"));

    // Regular session: the guard leaves the handler alone and no broker or context is used.
    const before = s.calls.broker.length;
    const r3 = await kustoTool.handler({}, {});
    assert.equal(r3, "cluster identity");
    assert.equal(s.calls.broker.length, before);
});

test("KQ-15 the worker delegation gives two trusted delegates with separate contexts", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    const catalog = {
        identityTokenStore: () => ({}),
        recordEvents: async () => {},
        getSessionIdentity: async () => ({ mode: "user", rootSessionId: "root", provider: OWNER.provider, subject: OWNER.subject }),
    };
    const delegation = mod.createIdentityAdoDelegation({ catalog, env: { ...ENV, PILOTSWARM_IDENTITY_SESSIONS: "1" }, log: () => {} });
    assert.ok(delegation);
    assert.equal(typeof delegation.delegate, "function");
    assert.equal(typeof delegation.kustoDelegate, "function");
    assert.notEqual(delegation.delegate, delegation.kustoDelegate);
    const keys = {};
    const ado = { name: "ado_rest", identityDelegation: "ado-fetch-v1",
        handler: async () => { keys.ado = Object.keys(globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore()).sort().join(","); return "a"; } };
    const kusto = { name: "kusto_wiring_test", identityDelegation: "kusto-fetch-v1",
        handler: async () => { keys.kusto = Object.keys(globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore()).sort().join(","); return "k"; } };
    assert.equal(mod.attachIdentityToolDelegates([ado, kusto], delegation), 2);
    const [ga, gk] = sessions.guardIdentitySessionToolHandlers([ado, kusto], { durableSessionId: "root" });
    assert.equal(await ga.handler({}, {}), "a");
    assert.equal(await gk.handler({}, {}), "k");
    assert.deepEqual(keys, { ado: "adoFetch,mode", kusto: "kustoFetch,mode" });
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
        assert.ok(!all.includes("sqladhoc.kusto"));
    } finally { Object.assign(console, saved); }
});
