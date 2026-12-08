/**
 * Identity sessions — the application's own ado_rest acts as the owner.
 *
 * There is no identity-only tool. In a Run-as-me session the guard runs a
 * statically registered ado_rest through the worker's trusted delegate: its
 * handler sees an identity tool context whose adoFetch asks the broker for the
 * owner's ADO token and sends one GET with it. A broker refusal throws a coded
 * error and never falls back to any other credential (no managed-identity call).
 * A regular session runs the handler unchanged. The token never reaches the tool
 * result or the logs.
 *
 * Run: node --test test/unit/identity-ado-tool.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const loadTool = () => import("../../dist/identity-ado-tools.js");
const loadSessions = () => import("../../dist/identity-sessions.js");
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.s2-ado-canary.sig";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ORG = "contoso";
/** The full settings: the handler checks the complete profile before it asks the broker. */
const ORG_ENV = Object.freeze({ ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG });
const ALICE_ADO = { id: "ado-alice", providerDisplayName: "Alice Owner", properties: { Account: { $value: "alice@contoso.test" } } };

function captureConsole() {
    const lines = [];
    const saved = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) {
        saved[m] = console[m];
        console[m] = (...args) => { lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); };
    }
    return { lines, restore: () => Object.assign(console, saved) };
}

function setup({ broker, response } = {}) {
    const calls = { broker: [], fetch: [], checks: [] };
    const fakeBroker = broker ?? {
        async getToken(req) { calls.broker.push(req); return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; },
        async assertCurrent(lease) { calls.checks.push(lease); },
    };
    const fakeFetch = async (url, init) => {
        calls.fetch.push({ url: String(url), headers: init?.headers, method: init?.method, body: init?.body, redirect: init?.redirect });
        const r = response ?? { status: 200, body: { authenticatedUser: ALICE_ADO, authorizedUser: ALICE_ADO, instanceId: "i-1" } };
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    };
    const resolveIdentity = async (sessionId) => (sessionId === "child-1" || sessionId === "root-1"
        ? { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject }
        : { mode: "managed", rootSessionId: sessionId, provider: null, subject: null });
    return { calls, fakeBroker, fakeFetch, resolveIdentity };
}

const resultText = (r) => (typeof r === "string" ? r : JSON.stringify(r));
const CONN_URL = `https://dev.azure.com/${ORG}/_apis/connectionData`;

function makeFetch(s, opts = {}) {
    return (async () => {
        const { createIdentityAdoFetch } = await loadTool();
        return createIdentityAdoFetch({ broker: s.fakeBroker, resolveIdentity: s.resolveIdentity, organization: opts.organization ?? ORG,
            env: opts.env ?? ORG_ENV, fetch: s.fakeFetch, log: opts.log ?? (() => {}) });
    })();
}

async function rejectsWith(promise, code) {
    let err;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, `expected ${code}`);
    assert.equal(err.code, code);
    assert.match(err.message, new RegExp(`^${code}: `));
    return err;
}

/**
 * A stand-in for the application's ado_rest (its tools.js): it uses the identity tool context's adoFetch when one
 * is active, and its own managed-identity credential otherwise. Its result shape is the same in both modes.
 */
function stubAdoRest(calls) {
    const tool = {
        name: "ado_rest",
        identityDelegation: "ado-fetch-v1",
        handler: async (args) => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            const url = `https://dev.azure.com/${ORG}/${args.path}`;
            try {
                let res;
                if (ctx) {
                    res = await ctx.adoFetch(url, { method: args.method ?? "GET", headers: { Accept: "application/json" } });
                } else {
                    calls.mi.push(url);
                    res = new Response(JSON.stringify({ authenticatedUser: { id: "cluster-mi" } }), { status: 200 });
                }
                return { url, status: res.status, ok: res.ok, content_type: "application/json", body: await res.json() };
            } catch (e) {
                return `ERROR: ado_rest GET ${url} failed: ${e.message}`;
            }
        },
    };
    return tool;
}

test("ADO-01 ado_rest is the owner-token tool: allowed in identity sessions, no longer a credential tool, no ado_connection_data", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    assert.equal(mod.ADO_REST_TOOL, "ado_rest");
    assert.equal(mod.IDENTITY_ADO_FETCH_DELEGATION, "ado-fetch-v1");
    assert.deepEqual([...sessions.IDENTITY_OWNER_TOKEN_TOOLS], ["ado_rest"]);
    const policy = await import("../../dist/identity-tool-policy.js");
    assert.equal(policy.toolCredentialClass("ado_rest"), "delegated");
    assert.equal(policy.toolCredentialClass("ado_connection_data"), "stamp");
    assert.equal(mod.createAdoConnectionDataTool, undefined);
    assert.equal(mod.createIdentityTokenTools, undefined);
    const index = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
    assert.ok(!/trustIdentityToolDelegate|createIdentityAdoDelegation/.test(index), "a package cannot mint a trusted delegate");
});

test("ADO-02 adoFetch sends one GET with the owner's broker token and returns ADO's response unchanged", async () => {
    const s = setup();
    const logs = [];
    const fetchFor = await makeFetch(s, { log: (m) => logs.push(m) });
    const con = captureConsole();
    let res;
    try {
        res = await fetchFor({ sessionId: "sdk-x", durableSessionId: "child-1", agent: "generic" })(CONN_URL,
            { method: "GET", headers: { Accept: "application/json", Authorization: "Bearer smuggled", Cookie: "c=1" } });
    } finally { con.restore(); }
    assert.equal(s.calls.broker.length, 1);
    assert.deepEqual(
        { sessionId: s.calls.broker[0].sessionId, rootSessionId: s.calls.broker[0].rootSessionId, owner: s.calls.broker[0].owner, resourceKey: s.calls.broker[0].resourceKey, action: s.calls.broker[0].action },
        { sessionId: "child-1", rootSessionId: "root-1", owner: OWNER, resourceKey: "ado", action: "Read Azure DevOps as you (ado_rest GET)" });
    assert.equal(s.calls.fetch.length, 1);
    assert.equal(s.calls.fetch[0].url, CONN_URL);
    const h = new Headers(s.calls.fetch[0].headers);
    assert.equal(h.get("authorization"), `Bearer ${CANARY}`, "the caller's own Authorization is replaced");
    assert.equal(h.get("cookie"), null);
    assert.equal(h.get("x-tfs-fedauthredirect"), "Suppress");
    assert.equal(res.status, 200);
    assert.equal((await res.json()).authenticatedUser.id, "ado-alice");
    assert.ok(!con.lines.join("\n").includes(CANARY), "the token must not reach the logs");
    assert.deepEqual(logs, ["[identity] ado_rest identity=user-delegated session=child-1 status=200"]);
});

test("ADO-03 a broker refusal throws the code; no request is sent and there is no fallback", async () => {
    for (const code of ["IDENTITY_TOKEN_APPROVAL_DENIED", "IDENTITY_TOKEN_APPROVAL_TIMEOUT", "IDENTITY_SIGNIN_EXPIRED", "IDENTITY_TOKEN_LIVE_DISABLED"]) {
        const err = Object.assign(new Error(`refused: ${code}`), { code });
        const s = setup({ broker: { async getToken() { throw err; } } });
        const fetchFor = await makeFetch(s);
        const e = await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL), code);
        assert.match(e.message, /never uses the cluster identity/);
        assert.equal(s.calls.fetch.length, 0, `${code}: no request without the owner's token`);
    }
});

test("ADO-03f every refusal tells the user what to do next, in plain words", async () => {
    const expected = {
        IDENTITY_TOKEN_APPROVAL_TIMEOUT: /Next: nothing was sent and the request was cancelled\. Ask again, then click Allow when the prompt appears on any portal page\.$/,
        IDENTITY_TOKEN_APPROVAL_DENIED: /Next: ask again and click Allow if you want to continue\.$/,
        IDENTITY_SIGNIN_EXPIRED: /Next: sign in to the portal again, then ask again\.$/,
        IDENTITY_TOKEN_REVOKED: /Next: ask again and click Allow to give this session access again\.$/,
        IDENTITY_TOKEN_STORE_UNAVAILABLE: /Next: wait a minute, then ask again\.$/,
        IDENTITY_TOKEN_LIVE_DISABLED: /Next: ask an administrator to turn on user tokens, or use a regular session \(it runs as the cluster identity, not as you\)\.$/,
        SOMETHING_ELSE: /Next: wait a minute, then ask again\.$/,
    };
    for (const [code, next] of Object.entries(expected)) {
        const s = setup({ broker: { async getToken() { throw Object.assign(new Error("x"), { code }); } } });
        const fetchFor = await makeFetch(s);
        let err;
        try { await fetchFor({ durableSessionId: "child-1" })(CONN_URL); } catch (e) { err = e; }
        assert.match(err.message, /never uses the cluster identity; nothing was sent\. Next: /, code);
        assert.match(err.message, next, code);
    }
    // Not configured on this worker.
    const s = setup();
    const fetchFor = await makeFetch(s, { env: { PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG } });
    let err;
    try { await fetchFor({ durableSessionId: "child-1" })(CONN_URL); } catch (e) { err = e; }
    assert.match(err.message, /User tokens are not configured on this worker; nothing was sent\. Next: ask an administrator to turn on user tokens, or use a regular session \(it runs as the cluster identity, not as you\)\.$/);
    // An expired token handed back by the broker.
    const exp = setup({ broker: { async getToken() { return { token: CANARY, expiresAt: Date.now() - 1 }; } } });
    try { await (await makeFetch(exp))({ durableSessionId: "child-1" })(CONN_URL); } catch (e) { err = e; }
    assert.match(err.message, /^IDENTITY_SIGNIN_EXPIRED: .*Next: sign in to the portal again, then ask again\.$/);
});

test("ADO-03b another organization, origin or credentialed URL is refused before the broker is asked", async () => {
    for (const organization of ["fabrikam", "https://dev.azure.com/fabrikam", "https://evil.example/contoso", "contoso/../fabrikam", "", "https://dev.azure.com/contoso/"]) {
        const s = setup();
        const fetchFor = await makeFetch(s, { organization });
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_ADO_ORGANIZATION_INVALID");
        assert.equal(s.calls.broker.length + s.calls.fetch.length, 0, `${organization}: nothing asked or sent`);
    }
    for (const url of ["https://dev.azure.com/fabrikam/_apis/connectionData", "https://evil.example/contoso/_apis/connectionData",
        "https://u:p@dev.azure.com/contoso/_apis/connectionData", "http://dev.azure.com/contoso/_apis/connectionData",
        "https://contoso.visualstudio.com/_apis/connectionData", "not a url"]) {
        const s = setup();
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(url), "IDENTITY_ADO_ORGANIZATION_INVALID");
        assert.equal(s.calls.broker.length + s.calls.fetch.length, 0, `${url}: nothing asked or sent`);
    }
});

test("ADO-03c an unknown broker failure becomes IDENTITY_TOKEN_UNAVAILABLE; its message and code are never forwarded", async () => {
    for (const err of [
        Object.assign(new Error(`upstream said ${CANARY}`), { code: "AADSTS50076" }),
        new Error(`Bearer ${CANARY}`),
        Object.assign(new Error("x"), { code: "IDENTITY_SOMETHING_NEW" }),
    ]) {
        const s = setup({ broker: { async getToken() { throw err; } } });
        const fetchFor = await makeFetch(s);
        const e = await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_TOKEN_UNAVAILABLE");
        assert.ok(!e.message.includes(CANARY));
        assert.ok(!/AADSTS|IDENTITY_SOMETHING_NEW|upstream/.test(e.message));
        assert.equal(s.calls.fetch.length, 0);
    }
});

test("ADO-03d without a configured organization even its own organization is refused; a passed deadline is not dispatched", async () => {
    for (const env of [{}, { PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "" }, { PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "contoso/x" }]) {
        const s = setup();
        const fetchFor = await makeFetch(s, { env });
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_ADO_ORGANIZATION_INVALID");
        assert.equal(s.calls.broker.length + s.calls.fetch.length, 0, "nothing asked or sent");
    }
    for (const expiresAt of [Date.now() - 1, Number.NaN, undefined, "9999999999999"]) {
        const s = setup({ broker: { async getToken() { return { token: CANARY, expiresAt }; }, async assertCurrent() {} } });
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_SIGNIN_EXPIRED");
        assert.equal(s.calls.fetch.length, 0);
    }
});

test("ADO-03e only GET is supported in a Run-as-me session; nothing else is sent", async () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE", "post"]) {
        const s = setup();
        const fetchFor = await makeFetch(s);
        const e = await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL, { method }), "IDENTITY_TOOL_NOT_SUPPORTED");
        assert.match(e.message, /GET only/);
        assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
    }
});

test("ADO-04 outside an identity tree adoFetch refuses (no token, no request)", async () => {
    for (const inv of [{ durableSessionId: "managed-1" }, {}, { sessionId: 7 }]) {
        const s = setup();
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor(inv)(CONN_URL), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
    }
});

test("ADO-05 a network failure is one attempt with a fixed message; a redirect is never followed", async () => {
    const s = setup();
    let inits = [];
    const failing = async (_url, init) => { inits.push(init); throw new Error(`socket ${CANARY}`); };
    const { createIdentityAdoFetch } = await loadTool();
    const fetchFor = createIdentityAdoFetch({ broker: s.fakeBroker, resolveIdentity: s.resolveIdentity, organization: ORG, env: ORG_ENV, fetch: failing, log: () => {} });
    const e = await rejectsWith(fetchFor({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_ADO_REQUEST_FAILED");
    assert.ok(!e.message.includes(CANARY));
    assert.equal(inits.length, 1, "no retry");
    assert.equal(inits[0].redirect, "error");
    assert.equal(inits[0].method, "GET");
});

test("ADO-06 the module has no managed-identity or worker-credential path", async () => {
    const src = fs.readFileSync(new URL("../../dist/identity-ado-tools.js", import.meta.url), "utf8");
    for (const banned of ["@azure/identity", "DefaultAzureCredential", "ManagedIdentityCredential", "WorkloadIdentityCredential", "AZURE_CLIENT_ID", "getWorkerToken", "mintAdoToken"]) {
        assert.ok(!src.includes(banned), `must not reference ${banned}`);
    }
});

// ── Worker wiring: the delegation exists only when every setting is present ──

const K8S_KEY = Buffer.alloc(32, 7).toString("base64");
function wiringCatalog() {
    const events = [];
    return {
        events,
        identityTokenStore: () => ({}),
        recordEvents: async (sessionId, evs) => { events.push({ sessionId, evs }); },
        getSessionIdentity: async () => ({ mode: "user", rootSessionId: "root", provider: OWNER.provider, subject: OWNER.subject }),
    };
}
/** The full trusted-worker settings: the live switch, the pinned key and the dedicated vault identity (synthetic). */
const fullEnv = () => ({
    PILOTSWARM_IDENTITY_SESSIONS: "1",
    PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG,
    ...fixtureKeyProviderEnv(),
});

test("ADO-07 the worker delegation exists only with the flag, a catalog token store and an organization", async () => {
    const mod = await loadTool();
    assert.ok(mod.createIdentityAdoDelegation({ catalog: wiringCatalog(), env: fullEnv(), log: () => {} }));
    assert.equal(mod.createIdentityAdoDelegation({ catalog: wiringCatalog(), env: { ...fullEnv(), PILOTSWARM_IDENTITY_SESSIONS: "" } }), null);
    assert.equal(mod.createIdentityAdoDelegation({ catalog: wiringCatalog(), env: { ...fullEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "" } }), null);
    assert.equal(mod.createIdentityAdoDelegation({ catalog: null, env: fullEnv() }), null);
    const noStore = wiringCatalog();
    delete noStore.identityTokenStore;
    assert.equal(mod.createIdentityAdoDelegation({ catalog: noStore, env: fullEnv() }), null);
});

test("ADO-08 a refused key provider gives no delegation and logs only the refusal code", async () => {
    const mod = await loadTool();
    const refusedEnvs = [
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "k8s-secret", PILOTSWARM_IDENTITY_TOKEN_KEY: K8S_KEY, PILOTSWARM_IDENTITY_TEST_STAMP: "1" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "fixture" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "managed-identity" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_ID: "" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_LIVE: "" }, "IDENTITY_TOKEN_LIVE_DISABLED"],
        [{ ...fullEnv(), AZURE_FEDERATED_TOKEN_FILE: "" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ];
    for (const [env, code] of refusedEnvs) {
        const logs = [];
        assert.equal(mod.createIdentityAdoDelegation({ catalog: wiringCatalog(), env, log: (m) => logs.push(m) }), null,
            env.PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER);
        assert.ok(logs.some((line) => line.includes(code)), `the refusal is logged with ${code}`);
        assert.ok(logs.every((line) => /^\[identity\] ado_rest user-token delegation not enabled: IDENTITY_[A-Z_]+$/.test(line)), "only the code is logged");
    }
});

test("ADO-09 a delegated ado_rest's approval request reaches the session events without a token, and nothing is sent", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    const catalog = wiringCatalog();
    catalog.identityTokenStore = () => ({
        getStoredToken: async () => null,
        putStoredToken: async () => true,
        revokeStoredToken: async () => false, evictStoredToken: async () => false,
        createRequest: async () => ({ generation: 0 }),
        takeHandoff: async () => null,
    });
    const sent = [];
    const delegation = mod.createIdentityAdoDelegation({ catalog, env: fullEnv(), fetch: async (u) => { sent.push(u); return new Response("{}"); },
        brokerOptions: { approvalTimeoutMs: 5, pollMs: 1, sleep: async () => {} }, log: () => {} });
    const calls = { mi: [] };
    const tool = stubAdoRest(calls);
    assert.equal(mod.attachIdentityToolDelegates([tool], delegation), 1);
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "root" });
    const result = await guarded.handler({ path: "_apis/connectionData" }, { sessionId: "sdk-internal" });
    assert.match(resultText(result), /^"?ERROR: ado_rest GET .* failed: IDENTITY_TOKEN_APPROVAL_TIMEOUT: /);
    assert.equal(calls.mi.length, 0, "no managed-identity call");
    assert.equal(sent.length, 0, "nothing sent");
    assert.ok(catalog.events.length > 0, "an approval request event was recorded");
    assert.ok(!JSON.stringify(catalog.events).includes(CANARY));
});

test("ADO-10 the approval request names the call as a route template, with no session title and no prompt text", async () => {
    const s = setup({ broker: { async getToken(req) { s.calls.broker.push(req); throw Object.assign(new Error("x"), { code: "IDENTITY_TOKEN_APPROVAL_TIMEOUT" }); } } });
    const fetchFor = await makeFetch(s);
    await rejectsWith(fetchFor({ durableSessionId: "child-1" })(`${CONN_URL}?api-version=7.1`), "IDENTITY_TOKEN_APPROVAL_TIMEOUT");
    assert.deepEqual(s.calls.broker[0].call, { toolName: "ado_rest", httpMethod: "GET", httpPath: `/${ORG}/_apis/connectionData`, url: `${CONN_URL}?api-version=7.1` });

    const mod = await loadTool();
    assert.equal(mod.describeIdentitySession, undefined, "the session description reader is gone");
    const catalog = wiringCatalog();
    catalog.identityTokenStore = () => ({
        getStoredToken: async () => null, putStoredToken: async () => true, revokeStoredToken: async () => false, evictStoredToken: async () => false,
        createRequest: async () => ({ generation: 0 }), takeHandoff: async () => null,
    });
    const reads = [];
    catalog.getSession = async (id) => { reads.push(id); return { title: "My work items", parentSessionId: null }; };
    catalog.getSessionEventsBefore = async (id) => { reads.push(`events:${id}`); return [{ data: { content: "who am I?" } }]; };
    const delegation = mod.createIdentityAdoDelegation({ catalog, env: fullEnv(), fetch: async () => new Response("{}"),
        brokerOptions: { approvalTimeoutMs: 5, pollMs: 1, sleep: async () => {} }, log: () => {} });
    const sessions = await loadSessions();
    const tool = stubAdoRest({ mi: [] });
    mod.attachIdentityToolDelegates([tool], delegation);
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "root" });
    assert.match(resultText(await guarded.handler({ path: "_apis/connectionData" }, { sessionId: "sdk-internal" })), /IDENTITY_TOKEN_APPROVAL_TIMEOUT/);
    const data = catalog.events[0].evs[0].data;
    assert.equal(data.toolName, "ado_rest");
    assert.equal(data.provider, "Azure DevOps");
    assert.equal(data.maskedCall, "GET /{organization}/_apis/connectionData");
    for (const field of ["askingSessionTitle", "promptExcerpt", "parentSessionId", "parentSessionTitle", "httpPath", "httpRoute", "resourceOrganization"]) assert.equal(data[field], undefined, field);
    assert.deepEqual(reads, [], "no title or prompt is read for the approval");
});

// ── Both session modes through the guard (owner contract: same tool, same result shape) ──

function delegationFrom(s, logs = []) {
    return (async () => {
        const mod = await loadTool();
        const sessions = await loadSessions();
        // A delegation built from the test broker: the same wrapper createIdentityAdoDelegation installs.
        const adoFetchFor = mod.createIdentityAdoFetch({ broker: s.fakeBroker, resolveIdentity: s.resolveIdentity, organization: ORG,
            env: ORG_ENV, fetch: s.fakeFetch, log: (m) => logs.push(m) });
        const storage = mod.identityToolContextStorage();
        const delegate = (handler, durableSessionId) => async (args, inv) =>
            storage.run({ mode: "user", adoFetch: adoFetchFor({ ...inv, durableSessionId }) }, () => handler(args, inv));
        sessions.trustIdentityToolDelegate(delegate, "ado-fetch-v1");
        return { delegate };
    })();
}

test("MODE-01 regular session: ado_rest runs unchanged with the cluster managed identity; no broker, no context", async () => {
    const mod = await loadTool();
    const s = setup();
    const calls = { mi: [] };
    const tool = stubAdoRest(calls);
    mod.attachIdentityToolDelegates([tool], await delegationFrom(s));
    const r = await tool.handler({ path: "_apis/connectionData" }, { sessionId: "managed-1" });
    assert.equal(calls.mi.length, 1);
    assert.equal(s.calls.broker.length + s.calls.fetch.length, 0);
    assert.equal(r.body.authenticatedUser.id, "cluster-mi");
});

test("MODE-02 Run-as-me session with a token: ado_rest sends the owner's delegated token only; same result shape as regular", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    const s = setup();
    const logs = [];
    const calls = { mi: [] };
    const tool = stubAdoRest(calls);
    mod.attachIdentityToolDelegates([tool], await delegationFrom(s, logs));
    const regular = await tool.handler({ path: "_apis/connectionData" }, { sessionId: "managed-1" });
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
    const r = await guarded.handler({ path: "_apis/connectionData" }, { sessionId: "sdk-internal" });
    assert.equal(calls.mi.length, 1, "only the regular call used the managed identity");
    assert.equal(s.calls.broker.length, 1);
    assert.equal(new Headers(s.calls.fetch[0].headers).get("authorization"), `Bearer ${CANARY}`);
    assert.equal(r.body.authenticatedUser.id, "ado-alice");
    assert.deepEqual(Object.keys(r).sort(), Object.keys(regular).sort(), "identical result schema in both modes");
    assert.ok(!resultText(r).includes(CANARY));
    assert.ok(!resultText(r).includes("user-delegated") && !/Identity:/.test(resultText(r)), "no identity label in the tool result");
    assert.ok(logs.some((l) => l.includes("identity=user-delegated")), "identity mode is logged server-side");
});

test("MODE-03 Run-as-me session with no or a failed token: an error, and no managed-identity call", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    for (const broker of [
        { async getToken() { throw Object.assign(new Error("no"), { code: "IDENTITY_TOKEN_APPROVAL_DENIED" }); } },
        { async getToken() { throw new Error("store down"); } },
        { async getToken() { return { token: CANARY, expiresAt: Date.now() - 1 }; } },
    ]) {
        const s = setup({ broker });
        const calls = { mi: [] };
        const tool = stubAdoRest(calls);
        mod.attachIdentityToolDelegates([tool], await delegationFrom(s));
        const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
        const r = await guarded.handler({ path: "_apis/connectionData" }, {});
        assert.match(resultText(r), /ERROR: ado_rest GET .* failed: IDENTITY_[A-Z_]+: /);
        assert.equal(calls.mi.length, 0, "never the cluster identity");
        assert.equal(s.calls.fetch.length, 0);
    }
});

test("MODE-04 Run-as-me session without a trusted delegate: ado_rest refuses with the existing refusal shape", async () => {
    const sessions = await loadSessions();
    const calls = { mi: [] };
    for (const tool of [stubAdoRest(calls), Object.assign(stubAdoRest(calls), { identityDelegate: (h) => h })]) {
        const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
        const r = await guarded.handler({ path: "_apis/connectionData" }, {});
        assert.equal(r.resultType, "failure");
        assert.equal(r.code, "IDENTITY_SESSION_DENIED");
        assert.match(r.textResultForLlm, /^IDENTITY_SESSION_DENIED: Tool ado_rest cannot act as you/);
        assert.match(r.textResultForLlm, /Next: ask an administrator to turn on user tokens, or use a regular session \(it runs as the cluster identity, not as you\)\.$/);
    }
    assert.equal(calls.mi.length, 0);
});

test("MODE-05 after Allow, ADO rejecting the owner's token (401) is returned as is: one request, no retry, never the cluster identity", async () => {
    const mod = await loadTool();
    const sessions = await loadSessions();
    const rejected = { $id: "1", message: "TF400813: The user is not authorized to access this resource.", typeKey: "UnauthorizedRequestException" };
    const s = setup({ response: { status: 401, body: rejected } });
    const logs = [];
    const calls = { mi: [] };
    const tool = stubAdoRest(calls);
    mod.attachIdentityToolDelegates([tool], await delegationFrom(s, logs));
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
    const r = await guarded.handler({ path: "_apis/connectionData" }, {});
    assert.equal(r.status, 401);
    assert.equal(r.ok, false);
    assert.match(r.body.message, /^TF400813: /);
    assert.equal(s.calls.broker.length, 1);
    assert.equal(s.calls.fetch.length, 1, "one request, no retry");
    assert.equal(new Headers(s.calls.fetch[0].headers).get("authorization"), `Bearer ${CANARY}`, "only the owner's token was sent");
    assert.equal(calls.mi.length, 0, "never the cluster identity");
    assert.ok(!resultText(r).includes(CANARY));
    assert.deepEqual(logs, ["[identity] ado_rest identity=user-delegated session=child-1 status=401"]);
});

test("ADO-ABORT the caller's signal reaches the request: aborted before send means nothing is sent; abort in flight cancels it", async () => {
    const pre = setup();
    const ac = new AbortController();
    ac.abort();
    await rejectsWith((await makeFetch(pre))({ durableSessionId: "child-1" })(CONN_URL, { signal: ac.signal }), "IDENTITY_ADO_REQUEST_FAILED");
    assert.equal(pre.calls.broker.length + pre.calls.fetch.length, 0);

    const mid = setup();
    const ac2 = new AbortController();
    mid.fakeBroker = { async getToken() { ac2.abort(); return { token: CANARY, expiresAt: Date.now() + 3_600_000 }; }, async assertCurrent() {} };
    await rejectsWith((await makeFetch(mid))({ durableSessionId: "child-1" })(CONN_URL, { signal: ac2.signal }), "IDENTITY_ADO_REQUEST_FAILED");
    assert.equal(mid.calls.fetch.length, 0, "aborted while the token was fetched: not sent");

    const s = setup();
    const ac3 = new AbortController();
    let seenSignal;
    s.fakeFetch = (_url, init) => new Promise((_resolve, reject) => {
        seenSignal = init.signal;
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        ac3.abort();
    });
    const e = await rejectsWith((await makeFetch(s))({ durableSessionId: "child-1" })(CONN_URL, { signal: ac3.signal }), "IDENTITY_ADO_REQUEST_FAILED");
    assert.ok(seenSignal.aborted, "the in-flight request is cancelled");
    assert.ok(!e.message.includes(CANARY));
});

test("ADO-RACE the generation check is the last step before dispatch: a revoke it reports sends nothing, and a broker without the check is refused", async () => {
    const order = [];
    const ok = setup();
    ok.fakeBroker = {
        async getToken() { order.push("getToken"); return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        async assertCurrent(lease) { order.push(`check:${lease?.id}`); },
    };
    const okFetch = ok.fakeFetch;
    ok.fakeFetch = async (...a) => { order.push("fetch"); return okFetch(...a); };
    await (await makeFetch(ok))({ durableSessionId: "child-1" })(CONN_URL);
    assert.deepEqual(order, ["getToken", "check:L", "fetch"]);

    const revoked = setup({ broker: {
        async getToken() { return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        async assertCurrent() { throw Object.assign(new Error(`revoked ${CANARY}`), { code: "IDENTITY_TOKEN_REVOKED" }); },
    } });
    const err = await rejectsWith((await makeFetch(revoked))({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_TOKEN_REVOKED");
    assert.ok(!err.message.includes(CANARY));
    assert.equal(revoked.calls.fetch.length, 0, "nothing is sent after a revoke");

    const noCheck = setup({ broker: { async getToken() { return { token: CANARY, expiresAt: Date.now() + 3_600_000 }; } } });
    await rejectsWith((await makeFetch(noCheck))({ durableSessionId: "child-1" })(CONN_URL), "IDENTITY_TOKEN_UNAVAILABLE");
    assert.equal(noCheck.calls.fetch.length, 0);
});

test("ADO-ABORT-CHECK an abort while the generation check is awaited sends nothing", async () => {
    const s = setup();
    const ac = new AbortController();
    s.fakeBroker = {
        async getToken() { return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        // The check still reports the lease current; the caller aborts while it runs.
        async assertCurrent() { await new Promise((r) => setTimeout(r, 5)); ac.abort(); await new Promise((r) => setTimeout(r, 5)); },
    };
    const err = await rejectsWith((await makeFetch(s))({ durableSessionId: "child-1" })(CONN_URL, { signal: ac.signal }), "IDENTITY_ADO_REQUEST_FAILED");
    assert.match(err.message, /cancelled; nothing was sent/);
    assert.equal(s.calls.fetch.length, 0, "no fetch after an abort during the check");
    assert.ok(!err.message.includes(CANARY));
});

// ---- WIQL: the one POST a Run-as-me session may send ----------------------------------------------------------------

const WIQL_URL = `https://dev.azure.com/${ORG}/_apis/wit/wiql?api-version=7.1`;
const WIQL_PROJECT_URL = `https://dev.azure.com/${ORG}/Fabrikam%20Fiber/_apis/wit/wiql?api-version=7.1&$top=10&timePrecision=true`;
const QUERY = "SELECT [System.Id] FROM WorkItems WHERE [System.CreatedBy] = @Me ORDER BY [System.CreatedDate] DESC";
const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json" };
const wiql = (body, extra = {}) => ({ method: "POST", headers: JSON_HEADERS, body, ...extra });
const NOTHING = (s, what) => assert.equal(s.calls.broker.length + s.calls.fetch.length, 0, `${what}: nothing asked or sent`);

async function refusedBeforeToken(url, init, what) {
    const s = setup();
    const fetchFor = await makeFetch(s);
    let err;
    try { await fetchFor({ durableSessionId: "child-1" })(url, init); } catch (e) { err = e; }
    assert.ok(err, `${what}: refused`);
    assert.ok(["IDENTITY_TOOL_NOT_SUPPORTED", "IDENTITY_ADO_ORGANIZATION_INVALID"].includes(err.code), `${what}: ${err.code}`);
    NOTHING(s, what);
    return err;
}

test("WIQL-01 POST to the organization or one project's wit/wiql sends one request with the owner's token and the reserialized query", async () => {
    for (const url of [WIQL_URL, WIQL_PROJECT_URL]) {
        const s = setup({ response: { status: 200, body: { workItems: [{ id: 1 }] } } });
        const fetchFor = await makeFetch(s);
        const raw = `  {\n "query" :  ${JSON.stringify(QUERY)} \n}  `;
        const res = await fetchFor({ durableSessionId: "child-1" })(url, wiql(raw));
        assert.equal(res.status, 200);
        assert.equal(s.calls.fetch.length, 1);
        const sent = s.calls.fetch[0];
        assert.equal(sent.url, url === WIQL_URL ? `${url}&$top=200` : url);
        assert.equal(sent.method, "POST");
        assert.equal(sent.redirect, "error");
        assert.equal(sent.body, JSON.stringify({ query: QUERY }));
        assert.equal(sent.headers.get("authorization"), `Bearer ${CANARY}`);
        assert.match(sent.headers.get("content-type"), /^application\/json; charset=utf-8$/);
        assert.equal(s.calls.broker.length, 1);
        assert.equal(s.calls.broker[0].call.httpMethod, "POST");
        assert.equal(s.calls.broker[0].action, "Run a work-item query (WIQL) as you (ado_rest POST)", "the prompt names the real method");
        assert.equal(s.calls.checks.length, 1, "the dispatch check runs for POST too");
        assert.ok(!JSON.stringify(s.calls.broker[0]).includes("System.CreatedBy"), "the query never reaches the broker");
    }
});

test("WIQL-02 other POST routes, lookalikes and bad query parameters are refused before the token is asked", async () => {
    const base = `https://dev.azure.com/${ORG}`;
    const urls = [
        `${base}/_apis/wit/wiql/0a1b2c3d?api-version=7.1`, `${base}/_apis/wit/wiql/?api-version=7.1`,
        `${base}/P/_apis/wit/workitems/$Bug?api-version=7.1`, `${base}/_apis/wit/workitemsbatch?api-version=7.1`,
        `${base}/P/_apis/wit/queries/Shared%20Queries?api-version=7.1`, `${base}/P/T/_apis/wit/wiql?api-version=7.1`,
        `${base}/_apis/wit/WIQL?api-version=7.1`, `${base}/P%2FQ/_apis/wit/wiql?api-version=7.1`,
        `${base}/P%5CQ/_apis/wit/wiql?api-version=7.1`, `${base}/%2E%2E/_apis/wit/wiql?api-version=7.1`,
        `${base}/./_apis/wit/wiql?api-version=7.1`, `${base}/P%00/_apis/wit/wiql?api-version=7.1`, `${base}/P%20Q/_apis/wit/wiql?api-version=7.1`.replace("%20", " "),
        `${base}/_apis/wit/wiql?api-version=7.1#frag`, `${base}/_apis/wit/wiql`, `${base}/_apis/wit/wiql?api-version=7.0`,
        `${base}/_apis/wit/wiql?api-version=7.1&api-version=7.1`, `${base}/_apis/wit/wiql?api-version=7.1&$expand=all`,
        `${base}/_apis/wit/wiql?api-version=7.1&$top=0`, `${base}/_apis/wit/wiql?api-version=7.1&$top=1001`,
        `${base}/_apis/wit/wiql?api-version=7.1&$top=1e3`, `${base}/_apis/wit/wiql?api-version=7.1&timePrecision=yes`,
        `${base}/_apis/connectionData?api-version=7.1`, `https://dev.azure.com.evil.test/${ORG}/_apis/wit/wiql?api-version=7.1`,
        `https://u:p@dev.azure.com/${ORG}/_apis/wit/wiql?api-version=7.1`, `http://dev.azure.com/${ORG}/_apis/wit/wiql?api-version=7.1`,
        `${base}/${"p".repeat(65)}/_apis/wit/wiql?api-version=7.1`,
    ];
    for (const url of urls) await refusedBeforeToken(url, wiql(JSON.stringify({ query: QUERY })), url);
});

test("WIQL-03 a body other than one JSON {query} SELECT within 64 KiB is refused before the token is asked", async () => {
    const bodies = [undefined, null, { query: QUERY }, "", "{}", '{"query":""}', '{"query":"   "}', '{"query":"UPDATE x"}',
        `{"query":${JSON.stringify(QUERY)},"x":1}`, `{"query":"a","query":${JSON.stringify(QUERY)}}`, `[${JSON.stringify({ query: QUERY })}]`,
        JSON.stringify(QUERY), `{query:${JSON.stringify(QUERY)}}`, `{"query":${JSON.stringify(QUERY)}`, `{"query":42}`,
        JSON.stringify({ query: `${QUERY} ${"x".repeat(65_536)}` }),
        // Fewer than 65,536 characters, more than 65,536 bytes.
        JSON.stringify({ query: `${QUERY} ${"é".repeat(33_000)}` })];
    for (const body of bodies) await refusedBeforeToken(WIQL_URL, wiql(body), `body ${String(body).slice(0, 40)}`);
    for (const headers of [{}, { "Content-Type": "text/plain" }, { "Content-Type": "application/json; charset=latin1" },
        { "Content-Type": "application/json", "Content-Encoding": "gzip" }]) {
        await refusedBeforeToken(WIQL_URL, { method: "POST", headers, body: JSON.stringify({ query: QUERY }) }, JSON.stringify(headers));
    }
    // The limit is on the bytes sent: exactly 65,536 is allowed.
    const s = setup();
    const fetchFor = await makeFetch(s);
    const at = JSON.stringify({ query: `${QUERY} ` }).length;
    const body = JSON.stringify({ query: `${QUERY} ${"x".repeat(65_536 - at)}` });
    assert.equal(Buffer.byteLength(body), 65_536);
    await fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(body));
    assert.equal(s.calls.fetch.length, 1);
});

test("WIQL-04 method overrides, a GET with a body and other methods to wit/wiql are refused before the token is asked", async () => {
    const body = JSON.stringify({ query: QUERY });
    for (const name of ["X-HTTP-Method-Override", "X-HTTP-Method", "X-Method-Override"]) {
        await refusedBeforeToken(WIQL_URL, wiql(body, { headers: { ...JSON_HEADERS, [name]: "PATCH" } }), `POST ${name}`);
        await refusedBeforeToken(CONN_URL, { method: "GET", headers: { [name]: "DELETE" } }, `GET ${name}`);
    }
    await refusedBeforeToken(CONN_URL, { method: "GET", body: "{}" }, "GET with a body");
    for (const method of ["PATCH", "PUT", "DELETE"]) await refusedBeforeToken(WIQL_URL, wiql(body, { method }), method);
});

test("WIQL-05 on POST a revoke, a broker refusal or an abort sends nothing and never falls back", async () => {
    const body = JSON.stringify({ query: QUERY });
    {
        const s = setup();
        s.fakeBroker.assertCurrent = async () => { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); };
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(body)), "IDENTITY_TOKEN_REVOKED");
        assert.equal(s.calls.fetch.length, 0);
    }
    {
        const s = setup({ broker: { async getToken() { throw Object.assign(new Error("x"), { code: "IDENTITY_TOKEN_REVOKED" }); }, async assertCurrent() {} } });
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(body)), "IDENTITY_TOKEN_REVOKED");
        assert.equal(s.calls.fetch.length, 0);
    }
    {
        const s = setup();
        const fetchFor = await makeFetch(s);
        const controller = new AbortController();
        controller.abort();
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(body, { signal: controller.signal })), "IDENTITY_ADO_REQUEST_FAILED");
        NOTHING(s, "aborted");
    }
    {
        const s = setup();
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor({ durableSessionId: "managed-1" })(WIQL_URL, wiql(body)), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        NOTHING(s, "managed");
    }
});

test("WIQL-06 the query text and a credential-like string in it never reach logs, the broker request or an error", async () => {
    const secret = "pat=abcd1234SECRETxyz";
    const query = `${QUERY} AND [System.Title] = '${secret}'`;
    const lines = [];
    const con = captureConsole();
    try {
        const s = setup();
        const fetchFor = await makeFetch(s, { log: (m) => lines.push(m) });
        await fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(JSON.stringify({ query })));
        assert.equal(s.calls.fetch.length, 1);
        assert.ok(!JSON.stringify(s.calls.broker).includes(secret), "not in the broker request");
        const bad = setup();
        const badFetch = await makeFetch(bad, { log: (m) => lines.push(m) });
        let err;
        try { await badFetch({ durableSessionId: "child-1" })(WIQL_URL, wiql(`{"query":"${secret}","x":1}`)); } catch (e) { err = e; }
        assert.ok(err && !err.message.includes(secret), "not in a refusal");
    } finally { con.restore(); }
    const all = [...lines, ...con.lines].join("\n");
    assert.ok(lines.length > 0);
    assert.ok(!all.includes(secret) && !all.includes("System.CreatedBy"), "not in logs");
});

test("WIQL-07 WIQL calls are rate limited per session; the limit refuses before the token is asked", async () => {
    const s = setup();
    const fetchFor = await makeFetch(s);
    const body = JSON.stringify({ query: QUERY });
    for (let i = 0; i < 30; i++) await fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(body));
    assert.equal(s.calls.fetch.length, 30);
    await rejectsWith(fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(body)), "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.equal(s.calls.broker.length, 30);
    // GET is not counted.
    await fetchFor({ durableSessionId: "child-1" })(CONN_URL);
    assert.equal(s.calls.fetch.length, 31);
});

test("WIQL-08 a WIQL query without $top is sent with $top=200; a given $top (1 to 1000) is kept", async () => {
    const s = setup({ response: { status: 200, body: { workItems: [{ id: 7 }] } } });
    const fetchFor = await makeFetch(s);
    const res = await fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(JSON.stringify({ query: QUERY })));
    assert.deepEqual(await res.json(), { workItems: [{ id: 7 }] });
    const sent = new URL(s.calls.fetch[0].url);
    assert.equal(sent.searchParams.get("$top"), "200");
    assert.equal(sent.searchParams.get("api-version"), "7.1");
    await fetchFor({ durableSessionId: "child-1" })(WIQL_PROJECT_URL, wiql(JSON.stringify({ query: QUERY })));
    assert.equal(s.calls.fetch[1].url, WIQL_PROJECT_URL);
    // A GET is not changed.
    await fetchFor({ durableSessionId: "child-1" })(CONN_URL);
    assert.equal(s.calls.fetch[2].url, CONN_URL);
});

test("WIQL-09 a WIQL response over 1 MiB is stopped while streaming, before it is buffered, with a clear error", async () => {
    const { IDENTITY_WIQL_MAX_RESPONSE_BYTES } = await loadTool();
    assert.equal(IDENTITY_WIQL_MAX_RESPONSE_BYTES, 1_048_576);
    const CHUNK = 64 * 1024;
    const streamed = (headers = {}) => {
        const state = { pulled: 0, cancelled: false };
        const body = new ReadableStream({
            pull(c) { state.pulled += CHUNK; c.enqueue(new Uint8Array(CHUNK).fill(0x20)); if (state.pulled >= 64 * 1024 * 1024) c.close(); },
            cancel() { state.cancelled = true; },
        }, { highWaterMark: 0 });
        return { state, response: new Response(body, { status: 200, headers: { "content-type": "application/json", ...headers } }) };
    };
    {
        const s = setup();
        const { state, response } = streamed();
        let signal;
        s.fakeFetch = async (url, init) => { s.calls.fetch.push({ url: String(url) }); signal = init.signal; return response; };
        const fetchFor = await makeFetch(s);
        const err = await rejectsWith(fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(JSON.stringify({ query: QUERY }))),
            "IDENTITY_ADO_RESPONSE_TOO_LARGE");
        assert.match(err.message, /larger than 1 MiB/);
        assert.ok(state.pulled <= IDENTITY_WIQL_MAX_RESPONSE_BYTES + 2 * CHUNK, `stopped early: pulled ${state.pulled}`);
        assert.ok(state.cancelled, "the stream is cancelled");
        assert.ok(signal.aborted, "the request is aborted");
    }
    {
        // A declared length over the cap is refused without reading the body.
        const s = setup();
        const { state, response } = streamed({ "content-length": String(5 * 1024 * 1024) });
        s.fakeFetch = async (url) => { s.calls.fetch.push({ url: String(url) }); return response; };
        const fetchFor = await makeFetch(s);
        await rejectsWith(fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(JSON.stringify({ query: QUERY }))), "IDENTITY_ADO_RESPONSE_TOO_LARGE");
        assert.equal(state.pulled, 0);
    }
    {
        // Exactly 1 MiB is returned whole, with status and headers kept.
        const s = setup();
        const full = "x".repeat(IDENTITY_WIQL_MAX_RESPONSE_BYTES);
        s.fakeFetch = async (url) => { s.calls.fetch.push({ url: String(url) }); return new Response(full, { status: 200, headers: { "content-type": "application/json" } }); };
        const fetchFor = await makeFetch(s);
        const res = await fetchFor({ durableSessionId: "child-1" })(WIQL_URL, wiql(JSON.stringify({ query: QUERY })));
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), "application/json");
        assert.equal((await res.text()).length, IDENTITY_WIQL_MAX_RESPONSE_BYTES);
    }
});
