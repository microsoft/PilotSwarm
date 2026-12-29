/**
 * Identity sessions — an application tool acts as the owner through userFetch.
 *
 * A statically registered tool that declares `identityCredential: "user"` runs, in a Run-as-me session, through the
 * worker's trusted user-token delegate: its handler sees an identity tool context whose userFetch asks the broker for
 * the owner's token for one configured audience and sends exactly one request with it. The SDK applies transport
 * hygiene only (https, no userinfo or port, refused credential headers, no redirects, a size cap, a timeout and an
 * optional per-session rate limit); which hosts and routes a tool may use is the application's policy. A broker
 * refusal throws a coded error and never falls back to any other credential. A regular session runs the handler
 * unchanged. The token never reaches the tool result, an error, an event or the logs.
 *
 * Run: node --test test/unit/identity-user-fetch.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
    fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCES_JSON, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry, withIdentityRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const loadMod = () => import("../../dist/identity-user-fetch.js");
const loadSessions = () => import("../../dist/identity-sessions.js");
const loadPolicy = () => import("../../dist/identity-tool-policy.js");
const loadBroker = () => import("../../dist/identity-token-broker.js");

const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.s2-user-fetch-canary.sig";
const QUERY_CANARY = "q-canary-7731";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ENV = Object.freeze({ ...fixtureKeyProviderEnv() });
const LABEL = "Example API";
const BASE = `https://${FIXTURE_RESOURCE_HOST}`;
const ITEM_URL = `${BASE}/items/42`;
const TOOL = "example_rest";
const DESCRIBE = Object.freeze({ routeTemplate: "/items/{id}", target: "items", readOnly: true });
const REQ = Object.freeze({ audience: FIXTURE_RESOURCE, describe: DESCRIBE });
const ALICE = Object.freeze({ id: "user-alice", displayName: "Alice Owner" });
const USER_SESSIONS = new Set(["child-1", "child-2", "root-1"]);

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
        async getToken(req) { calls.broker.push(req); return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; },
        async assertCurrent(lease) { calls.checks.push(lease); },
    };
    const s = { calls, fakeBroker };
    s.fakeFetch = async (url, init) => {
        calls.fetch.push({ url: String(url), headers: new Headers(init?.headers), method: init?.method, body: init?.body, redirect: init?.redirect, signal: init?.signal });
        const r = response ?? { status: 200, body: { user: ALICE } };
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    };
    s.resolveIdentity = async (sessionId) => (USER_SESSIONS.has(sessionId)
        ? { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" }
        : { mode: "default", rootSessionId: sessionId, provider: null, subject: null, identity: "default", binding: "ambient" });
    return s;
}

const resultText = (r) => (typeof r === "string" ? r : JSON.stringify(r));
const inv = (durableSessionId = "child-1") => ({ durableSessionId, toolName: TOOL });

/** userFetch for one invocation, built from the test broker. Reads s.fakeBroker / s.fakeFetch at call time. */
async function makeFetch(s, opts = {}) {
    const { createIdentityUserFetch } = await loadMod();
    return createIdentityUserFetch({
        broker: { getToken: (r) => s.fakeBroker.getToken(r), ...(typeof s.fakeBroker.assertCurrent === "function" ? { assertCurrent: (l) => s.fakeBroker.assertCurrent(l) } : {}) },
        resolveIdentity: opts.resolveIdentity ?? s.resolveIdentity,
        env: opts.env ?? ENV, fetch: (...a) => s.fakeFetch(...a), log: opts.log ?? (() => {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
}

async function getTokenFor(s) {
    const { createIdentityUserAccess } = await loadMod();
    return createIdentityUserAccess({
        broker: { getToken: (r) => s.fakeBroker.getToken(r), assertCurrent: (l) => s.fakeBroker.assertCurrent(l) },
        resolveIdentity: s.resolveIdentity, env: ENV, fetch: (...a) => s.fakeFetch(...a), log: () => {},
    }).getTokenFor(inv());
}

async function userFetchFor(s, opts = {}) {
    return (await makeFetch(s, opts))(opts.invocation ?? inv(opts.session));
}

async function rejectsWith(promise, code) {
    let err;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, `expected ${code}`);
    assert.equal(err.code, code);
    assert.match(err.message, new RegExp(`^${code}: `));
    assert.ok(!err.message.includes(CANARY), "no token in the error");
    assert.ok(!err.message.includes(QUERY_CANARY), "no URL argument in the error");
    return err;
}

const nothing = (s, what = "") => assert.equal(s.calls.broker.length + s.calls.fetch.length, 0, `${what}: nothing asked or sent`);

/**
 * A stand-in for an application tool: it uses the identity tool context's userFetch when one is active, and its own
 * stamp credential otherwise. Its result shape is the same in both modes.
 */
function stubExampleRest(calls, { name = TOOL, describe = DESCRIBE } = {}) {
    return {
        name,
        identityCredential: "user",
        handler: async (args) => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            const url = `${BASE}/${args.path}`;
            try {
                let res;
                if (ctx) {
                    res = await ctx.userFetch({ audience: FIXTURE_RESOURCE, describe }, url, { method: "GET", headers: { Accept: "application/json" } });
                } else {
                    calls.mi.push(url);
                    res = new Response(JSON.stringify({ user: { id: "cluster-mi" } }), { status: 200 });
                }
                return { url, status: res.status, ok: res.ok, content_type: "application/json", body: await res.json() };
            } catch (e) {
                return `ERROR: ${name} GET ${url} failed: ${e.message}`;
            }
        },
    };
}

test("UF-01 exports, binding and registration: a user-credential tool is delegated, a stamp tool is stamp, a package cannot mint a delegate", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    const policy = await loadPolicy();
    assert.equal(mod.IDENTITY_USER_FETCH_BINDING, "user-fetch-v1");
    assert.equal(mod.IDENTITY_TOOL_CONTEXT_SYMBOL, Symbol.for("pilotswarm.identityToolContext"));
    assert.equal(mod.IDENTITY_USER_FETCH_DEFAULT_MAX_RESPONSE_BYTES, 16 * 1_048_576);
    assert.equal(mod.IDENTITY_USER_FETCH_DEFAULT_TIMEOUT_MS, 60_000);
    assert.equal(mod.identityToolContextStorage(), globalThis[Symbol.for("pilotswarm.identityToolContext")]);
    assert.equal(mod.currentIdentityUserFetch(), null, "no user fetch outside a delegated tool call");
    await mod.identityToolContextStorage().run(
        { mode: "user", userFetch: async () => new Response() },
        async () => assert.equal(mod.currentIdentityUserFetch(), null, "a self-supplied context is not trusted"),
    );
    const root = await import("../../dist/index.js");
    assert.equal(root.currentIdentityUserFetch, mod.currentIdentityUserFetch, "the nullable accessor is a root SDK export");
    const user = { name: "example_reg_user", identityCredential: "user", handler: async () => "u" };
    const stamp = { name: "example_stamp_tool", identityCredential: "stamp", handler: async () => "s" };
    const unmarked = { name: "example_unmarked_tool", handler: async () => "n" };
    assert.equal(mod.attachIdentityToolDelegates([user, stamp, unmarked], null), 0, "no delegation: nothing attached");
    assert.equal(policy.toolCredentialClass("example_reg_user"), "delegated");
    assert.equal(policy.toolCredentialClass("example_stamp_tool"), "stamp");
    assert.equal(policy.toolCredentialClass("example_unmarked_tool"), "stamp", "an undeclared tool is stamp (fail closed)");
    assert.ok(sessions.isIdentityOwnerTokenTool("example_reg_user"));
    assert.ok(!sessions.isIdentityOwnerTokenTool("example_stamp_tool"));
    assert.ok(sessions.identityToolActsAsSessionUser(user));
    assert.ok(!sessions.identityToolActsAsSessionUser({ name: "example_reg_user" }), "only the declaration counts");
    // A stamp name never becomes a user tool.
    const promoted = { name: "example_stamp_tool", identityCredential: "user", handler: async () => "x" };
    assert.equal(mod.attachIdentityToolDelegates([promoted], null), 0);
    assert.equal(policy.toolCredentialClass("example_stamp_tool"), "stamp");
    for (const removed of ["createIdentityTokenTools", "describeIdentitySession"]) assert.equal(mod[removed], undefined, removed);
    const index = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
    assert.ok(!/trustIdentityToolDelegate|createIdentityUserDelegation/.test(index), "a package cannot mint a trusted delegate");
});

test("UF-02 userFetch sends one request with the owner's broker token, only in the Authorization header, and returns the response unchanged", async () => {
    const s = setup();
    const logs = [];
    const userFetch = await userFetchFor(s, { log: (m) => logs.push(m), invocation: { ...inv(), sessionId: "sdk-x", agent: "generic" } });
    const con = captureConsole();
    let res;
    try {
        res = await userFetch(REQ, ITEM_URL, { method: "GET", headers: { Accept: "application/json", "x-request-id": "rid-1" } });
    } finally { con.restore(); }
    assert.equal(s.calls.broker.length, 1);
    const req = s.calls.broker[0];
    assert.deepEqual(
        { sessionId: req.sessionId, rootSessionId: req.rootSessionId, owner: req.owner, resourceKey: req.resourceKey, action: req.action, agent: req.agent },
        { sessionId: "child-1", rootSessionId: "root-1", owner: OWNER, resourceKey: FIXTURE_RESOURCE_KEY, action: `Use ${LABEL} with your sign-in (${TOOL} GET)`, agent: "generic" });
    assert.deepEqual(req.call, { toolName: TOOL, httpMethod: "GET", httpPath: "/items/42", url: ITEM_URL, describe: { ...DESCRIBE } },
        "the approval call carries the tool's route template, target and readOnly");
    assert.ok(!JSON.stringify(req).includes(CANARY));
    assert.equal(s.calls.checks.length, 1, "the dispatch check ran");
    assert.equal(s.calls.fetch.length, 1);
    const sent = s.calls.fetch[0];
    assert.equal(sent.url, ITEM_URL);
    assert.equal(sent.method, "GET");
    assert.equal(sent.redirect, "error");
    assert.equal(sent.body, undefined);
    assert.equal(sent.headers.get("authorization"), `Bearer ${CANARY}`);
    assert.equal(sent.headers.get("x-request-id"), "rid-1");
    assert.equal(sent.headers.get("cookie"), null);
    for (const [name, value] of sent.headers) if (name !== "authorization") assert.ok(!value.includes(CANARY), `token only in Authorization (${name})`);
    assert.ok(!sent.url.includes(CANARY));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(await res.json(), { user: ALICE });
    assert.ok(!con.lines.join("\n").includes(CANARY), "the token must not reach the logs");
    assert.deepEqual(logs, [`[identity] ${TOOL} identity=user-delegated resource=${FIXTURE_RESOURCE_KEY} session=child-1 status=200`]);

    // The tool's own approval text is used (control characters removed) and never forwarded as part of the call description.
    await userFetch({ audience: FIXTURE_RESOURCE, describe: { ...DESCRIBE, action: "Read one\n item as you" } }, ITEM_URL);
    assert.equal(s.calls.broker[1].action, "Read one item as you");
    assert.equal(s.calls.broker[1].call.describe.action, undefined);

    // A POST body is sent as given; the method is the real one.
    await userFetch(REQ, `${BASE}/items/search`, { method: "post", headers: { "content-type": "application/json" }, body: '{"q":"x"}' });
    assert.equal(s.calls.fetch[2].method, "POST");
    assert.equal(s.calls.fetch[2].body, '{"q":"x"}');
    assert.equal(s.calls.broker[2].call.httpMethod, "POST");
    assert.equal(s.calls.fetch[2].headers.get("authorization"), `Bearer ${CANARY}`);
});

test("UF-02w a deferred call passes its sign-in deadline to the broker; a blocking call passes none", async () => {
    const s = setup();
    const userFetch = await userFetchFor(s);
    await userFetch(REQ, ITEM_URL, { deferApproval: true, deferApprovalUntil: 1_900_000_000_000 });
    await userFetch(REQ, ITEM_URL, { deferApprovalUntil: 1_900_000_000_000 });
    await userFetch(REQ, ITEM_URL, { deferApproval: true });
    assert.deepEqual(s.calls.broker.map((r) => [r.deferApproval, r.deferApprovalUntil]),
        [[true, 1_900_000_000_000], [undefined, undefined], [true, undefined]]);
});

test("UF-02b credential, cookie and method-override headers and an invalid method are refused before the token is asked", async () => {
    for (const name of ["Authorization", "authorization", "Proxy-Authorization", "Cookie", "X-HTTP-Method-Override", "X-HTTP-Method", "X-Method-Override"]) {
        const s = setup();
        const userFetch = await userFetchFor(s);
        const e = await rejectsWith(userFetch(REQ, ITEM_URL, { headers: { [name]: `Bearer smuggled ${CANARY}` } }), "IDENTITY_TOOL_NOT_SUPPORTED");
        assert.match(e.message, /nothing was sent\.$/);
        nothing(s, name);
    }
    for (const init of [{ method: "GE T" }, { method: "G3T" }, { method: "X".repeat(17) }, { headers: { "bad header": "x" } }, { headers: [["a"]] }]) {
        const s = setup();
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, init), "IDENTITY_TOOL_NOT_SUPPORTED");
        nothing(s, JSON.stringify(init));
    }
});

test("UF-03 a broker refusal throws the code; no request is sent and there is no fallback", async () => {
    for (const code of ["IDENTITY_TOKEN_APPROVAL_DENIED", "IDENTITY_TOKEN_APPROVAL_TIMEOUT", "IDENTITY_SIGNIN_EXPIRED", "IDENTITY_TOKEN_LIVE_DISABLED",
        "IDENTITY_TOKEN_REVOKED", "IDENTITY_TOKEN_STORE_UNAVAILABLE", "IDENTITY_TOKEN_CLAIMS_REFUSED", "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"]) {
        const err = Object.assign(new Error(`refused: ${code} ${CANARY}`), { code });
        const s = setup({ broker: { async getToken() { throw err; }, async assertCurrent() {} } });
        const e = await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL), code);
        assert.match(e.message, new RegExp(`^${code}: Your ${LABEL} token is not available, and an owner-bound session never uses the deployment's own credentials; nothing was sent\\. Next: `));
        assert.equal(s.calls.fetch.length, 0, `${code}: no request without the owner's token`);
    }
});

test("UF-03f every refusal tells the user what to do next, in plain words", async () => {
    const { identityTokenNextStep, IDENTITY_NEXT_ENABLE_TOKENS } = await loadMod();
    assert.equal(IDENTITY_NEXT_ENABLE_TOKENS, "Next: ask an administrator to turn on user tokens, or use a regular session (it uses the deployment's own credentials, not your sign-in).");
    const expected = {
        IDENTITY_TOKEN_APPROVAL_TIMEOUT: /Next: nothing was sent and the request was cancelled\. Ask again, then click Allow when the prompt appears on any portal page\.$/,
        IDENTITY_TOKEN_APPROVAL_DENIED: /Next: ask again and click Allow if you want to continue\.$/,
        IDENTITY_SIGNIN_EXPIRED: /Next: sign in to the portal again, then ask again\.$/,
        IDENTITY_TOKEN_REVOKED: /Next: ask again and click Allow to give this session access again\.$/,
        IDENTITY_TOKEN_STORE_UNAVAILABLE: /Next: wait a minute, then ask again\.$/,
        IDENTITY_TOKEN_CLAIMS_REFUSED: /Next: the sign-in returned an application token, not your user token\. .*then ask again\.$/,
        IDENTITY_TOKEN_LIVE_DISABLED: /Next: ask an administrator to turn on user tokens, or use a regular session \(it uses the deployment's own credentials, not your sign-in\)\.$/,
        IDENTITY_TOKEN_KEY_PROVIDER_REFUSED: /Next: ask an administrator to turn on user tokens/,
        SOMETHING_ELSE: /Next: wait a minute, then ask again\.$/,
    };
    for (const [code, next] of Object.entries(expected)) {
        assert.match(identityTokenNextStep(code), next, code);
        const s = setup({ broker: { async getToken() { throw Object.assign(new Error("x"), { code }); }, async assertCurrent() {} } });
        let err;
        try { await (await userFetchFor(s))(REQ, ITEM_URL); } catch (e) { err = e; }
        assert.match(err.message, /never uses the deployment's own credentials; nothing was sent\. Next: /, code);
        assert.match(err.message, next, code);
    }
    // Not configured on this worker: the resource is named, but there is no key provider or token profile.
    const s = setup();
    let err;
    try { await (await userFetchFor(s, { env: { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON } }))(REQ, ITEM_URL); } catch (e) { err = e; }
    assert.ok(err, "refused");
    assert.match(err.message, /^IDENTITY_[A-Z_]+: User tokens are not configured on this worker; nothing was sent\. Next: ask an administrator to turn on user tokens, or use a regular session \(it uses the deployment's own credentials, not your sign-in\)\.$/);
    nothing(s, "unconfigured");
    // An expired token handed back by the broker.
    const exp = setup({ broker: { async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() - 1 }; }, async assertCurrent() {} } });
    err = undefined;
    try { await (await userFetchFor(exp))(REQ, ITEM_URL); } catch (e) { err = e; }
    assert.match(err.message, new RegExp(`^IDENTITY_SIGNIN_EXPIRED: Your ${LABEL} token has expired; nothing was sent\\. Next: sign in to the portal again, then ask again\\.$`));
});

test("UF-03c an unknown broker failure becomes IDENTITY_TOKEN_UNAVAILABLE; its message and code are never forwarded", async () => {
    for (const err of [
        Object.assign(new Error(`upstream said ${CANARY}`), { code: "AADSTS50076" }),
        new Error(`Bearer ${CANARY}`),
        Object.assign(new Error("x"), { code: "IDENTITY_SOMETHING_NEW" }),
        "a string",
        null,
    ]) {
        const s = setup({ broker: { async getToken() { throw err; }, async assertCurrent() {} } });
        const e = await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL), "IDENTITY_TOKEN_UNAVAILABLE");
        assert.ok(!/AADSTS|IDENTITY_SOMETHING_NEW|upstream|a string/.test(e.message));
        assert.equal(s.calls.fetch.length, 0);
    }
});

test("UF-03d a missing or passed token deadline is not dispatched", async () => {
    for (const expiresAt of [Date.now() - 1, Number.NaN, undefined, "9999999999999", Number.POSITIVE_INFINITY]) {
        const s = setup({ broker: { async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt }; }, async assertCurrent() {} } });
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL), "IDENTITY_SIGNIN_EXPIRED");
        assert.equal(s.calls.fetch.length, 0, String(expiresAt));
    }
});

test("UF-URL http, userinfo, a written port and a non-URL are refused before the broker is asked", async () => {
    for (const url of [
        `http://${FIXTURE_RESOURCE_HOST}/items/42`,
        `https://u:p@${FIXTURE_RESOURCE_HOST}/items/42`,
        `https://u@${FIXTURE_RESOURCE_HOST}/items/42`,
        `https://${FIXTURE_RESOURCE_HOST}@evil.example.test/items/42`,
        `https://${FIXTURE_RESOURCE_HOST}:8443/items/42`,
        `https://${FIXTURE_RESOURCE_HOST}:443/items/42`,
        `https://${FIXTURE_RESOURCE_HOST}:/items/42`,
        `ftp://${FIXTURE_RESOURCE_HOST}/items/42`,
        `file:///etc/passwd`,
        "not a url",
        "",
    ]) {
        const s = setup();
        const e = await rejectsWith((await userFetchFor(s))(REQ, url), "IDENTITY_DELEGATED_URL_INVALID");
        assert.match(e.message, /must be https, with no user name, password or port; nothing was sent\.$/);
        nothing(s, url);
    }
});

test("UF-AUD only a configured resource or one of its audiences gets a token; anything else is IDENTITY_TOKEN_RESOURCE_UNKNOWN", async () => {
    for (const request of [{ audience: "api://other-api" }, { audience: "" }, { audience: 42 }, {}, undefined, { audience: `${FIXTURE_RESOURCE}/x` }]) {
        const s = setup();
        const e = await rejectsWith((await userFetchFor(s))(request, ITEM_URL), "IDENTITY_TOKEN_RESOURCE_UNKNOWN");
        assert.match(e.message, /no user-token resource for that audience; nothing was sent\. Next: ask an administrator to turn on user tokens/);
        nothing(s, JSON.stringify(request));
    }
    // No resource configured at all.
    const noRes = { ...ENV };
    delete noRes.PILOTSWARM_IDENTITY_TOKEN_RESOURCES;
    const s = setup();
    await rejectsWith((await userFetchFor(s, { env: noRes }))(REQ, ITEM_URL), "IDENTITY_TOKEN_RESOURCE_UNKNOWN");
    nothing(s, "no resources");
    // A listed audience and a trailing slash name the same resource.
    const AUD = "55555555-5555-5555-5555-555555555555";
    const env = { ...ENV, PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({ [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: LABEL, resource: FIXTURE_RESOURCE, audiences: [FIXTURE_RESOURCE, AUD] } }) };
    const ok = setup();
    const userFetch = await userFetchFor(ok, { env });
    await userFetch({ audience: AUD, describe: DESCRIBE }, ITEM_URL);
    await userFetch({ audience: `${FIXTURE_RESOURCE}/`, describe: DESCRIBE }, ITEM_URL);
    assert.deepEqual(ok.calls.broker.map((r) => r.resourceKey), [FIXTURE_RESOURCE_KEY, FIXTURE_RESOURCE_KEY]);
    assert.equal(ok.calls.fetch.length, 2);
});

test("UF-04 outside an identity tree userFetch refuses (no token, no request)", async () => {
    const partial = { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: null };
    for (const [invocation, resolveIdentity] of [
        [{ durableSessionId: "managed-1" }, undefined], [{}, undefined], [{ sessionId: 7 }, undefined],
        [inv(), async () => partial], [inv(), async () => null], [inv(), async () => { throw new Error(CANARY); }],
    ]) {
        const s = setup();
        const e = await rejectsWith((await userFetchFor(s, { invocation, ...(resolveIdentity ? { resolveIdentity } : {}) }))(REQ, ITEM_URL), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        assert.match(e.message, /only used in the owner's own owner-bound session; nothing was sent\.$/);
        nothing(s, JSON.stringify(invocation));
    }
});

test("UF-05 a network failure is one attempt with a fixed message; a redirect is never followed", async () => {
    const s = setup();
    const inits = [];
    s.fakeFetch = async (_url, init) => { inits.push(init); throw new Error(`socket ${CANARY}`); };
    const e = await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL), "IDENTITY_DELEGATED_REQUEST_FAILED");
    assert.equal(e.message, `IDENTITY_DELEGATED_REQUEST_FAILED: The ${LABEL} request did not complete.`);
    assert.equal(inits.length, 1, "no retry");
    assert.equal(inits[0].redirect, "error");
    assert.equal(inits[0].method, "GET");

    // A redirect answer: with redirect "error" fetch rejects, so the token is never forwarded to the new location.
    const r = setup();
    const seen = [];
    r.fakeFetch = async (url, init) => {
        seen.push(String(url));
        if (init.redirect === "error") throw new TypeError("fetch failed: unexpected redirect");
        return new Response(null, { status: 302, headers: { location: "https://evil.example.test/" } });
    };
    await rejectsWith((await userFetchFor(r))(REQ, ITEM_URL), "IDENTITY_DELEGATED_REQUEST_FAILED");
    assert.deepEqual(seen, [ITEM_URL], "one request, the redirect is not followed");
});

test("UF-06 the module has no managed-identity or worker-credential path", async () => {
    const src = fs.readFileSync(new URL("../../dist/identity-user-fetch.js", import.meta.url), "utf8");
    for (const banned of ["@azure/identity", "DefaultAzureCredential", "ManagedIdentityCredential", "WorkloadIdentityCredential", "AZURE_CLIENT_ID", "getWorkerToken"]) {
        assert.ok(!src.includes(banned), `must not reference ${banned}`);
    }
});

// ── Worker wiring: the delegation exists only when every setting is present ──

const K8S_KEY = Buffer.alloc(32, 7).toString("base64");
function wiringCatalog(resolveIdentity) {
    const events = [];
    return {
        events,
        identityTokenStore: () => ({}),
        recordEvents: async (sessionId, evs) => { events.push({ sessionId, evs }); },
        getSessionIdentity: resolveIdentity ?? (async () => ({ mode: "user", rootSessionId: "root", provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" })),
    };
}
/** The full trusted-worker settings: the live switch, the pinned key, the dedicated vault identity and the resources (synthetic). */
const fullEnv = () => ({ PILOTSWARM_IDENTITY_SESSIONS: "1", ...fixtureKeyProviderEnv() });
const DELEGATION_LOG = /^\[identity\] user-token delegation not enabled: /;

test("UF-07 the worker delegation exists only with the flag, a catalog token store, a key provider and token resources", async () => {
    const mod = await loadMod();
    const ok = mod.createIdentityUserDelegation({ catalog: wiringCatalog(), env: fullEnv(), log: () => {} });
    assert.ok(ok);
    assert.equal(typeof ok.delegate, "function");
    assert.equal(ok.audit, null, "the tool-call audit is off unless set");
    const sessions = await loadSessions();
    assert.equal(sessions.trustedIdentityDelegateBinding(ok.delegate), "user-fetch-v1");
    assert.equal(withIdentityRegistry(false, () => mod.createIdentityUserDelegation({ catalog: wiringCatalog(), env: fullEnv() })), null);
    assert.equal(mod.createIdentityUserDelegation({ catalog: null, env: fullEnv() }), null);
    const noStore = wiringCatalog();
    delete noStore.identityTokenStore;
    assert.equal(mod.createIdentityUserDelegation({ catalog: noStore, env: fullEnv() }), null);
    for (const resources of [undefined, "{}", "not json"]) {
        const env = fullEnv();
        if (resources === undefined) delete env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES; else env.PILOTSWARM_IDENTITY_TOKEN_RESOURCES = resources;
        const logs = [];
        assert.equal(mod.createIdentityUserDelegation({ catalog: wiringCatalog(), env, log: (m) => logs.push(m) }), null, String(resources));
        assert.ok(logs.length > 0 && logs.every((l) => DELEGATION_LOG.test(l)), `${resources}: ${logs.join(" | ")}`);
    }
    // The tool-call audit is on but this catalog has no audit table.
    const logs = [];
    assert.equal(mod.createIdentityUserDelegation({ catalog: wiringCatalog(), env: fullEnv(), toolAudit: "on", log: (m) => logs.push(m) }), null);
    assert.ok(logs.some((l) => l.includes("IDENTITY_AUDIT_UNAVAILABLE")));
});

test("UF-08 a refused key provider gives no delegation and logs only the refusal code", async () => {
    const mod = await loadMod();
    const refusedEnvs = [
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "k8s-secret", PILOTSWARM_IDENTITY_TOKEN_KEY: K8S_KEY }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "fixture" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER: "managed-identity" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_KEY_ID: "" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
        [{ ...fullEnv(), PILOTSWARM_IDENTITY_TOKEN_LIVE: "" }, "IDENTITY_TOKEN_LIVE_DISABLED"],
        [{ ...fullEnv(), AZURE_FEDERATED_TOKEN_FILE: "" }, "IDENTITY_TOKEN_KEY_PROVIDER_REFUSED"],
    ];
    for (const [env, code] of refusedEnvs) {
        const logs = [];
        assert.equal(mod.createIdentityUserDelegation({ catalog: wiringCatalog(), env, log: (m) => logs.push(m) }), null,
            env.PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER);
        assert.ok(logs.some((line) => line.includes(code)), `the refusal is logged with ${code}: ${logs.join(" | ")}`);
        assert.ok(logs.every((line) => /^\[identity\] user-token delegation not enabled: IDENTITY_[A-Z_]+$/.test(line)), "only the code is logged");
        assert.ok(!logs.join("\n").includes(K8S_KEY));
    }
});

function pendingStore() {
    return {
        getStoredToken: async () => null,
        putStoredToken: async () => true,
        revokeStoredToken: async () => false, evictStoredToken: async () => false,
        createRequest: async () => ({ generation: 0 }),
        takeHandoff: async () => null,
    };
}

test("UF-09 a delegated tool's approval request reaches the session events without a token, and nothing is sent", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    const catalog = wiringCatalog();
    catalog.identityTokenStore = pendingStore;
    const sent = [];
    const delegation = mod.createIdentityUserDelegation({ catalog, env: fullEnv(), fetch: async (u) => { sent.push(u); return new Response("{}"); },
        brokerOptions: { approvalTimeoutMs: 5, pollMs: 1, sleep: async () => {} }, log: () => {} });
    const calls = { mi: [] };
    const tool = stubExampleRest(calls);
    assert.equal(mod.attachIdentityToolDelegates([tool], delegation), 1);
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "root" });
    const result = await guarded.handler({ path: "items/42" }, { sessionId: "sdk-internal" });
    assert.match(resultText(result), new RegExp(`^"?ERROR: ${TOOL} GET .* failed: IDENTITY_TOKEN_APPROVAL_TIMEOUT: `));
    assert.equal(calls.mi.length, 0, "no managed-identity call");
    assert.equal(sent.length, 0, "nothing sent");
    assert.ok(catalog.events.length > 0, "an approval request event was recorded");
    assert.ok(!JSON.stringify(catalog.events).includes(CANARY));
});

test("UF-10 the approval request names the call by the tool's route template and target, with the base URL only, no session title and no prompt text", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    assert.equal(mod.describeIdentitySession, undefined, "the session description reader is gone");
    const catalog = wiringCatalog();
    catalog.identityTokenStore = pendingStore;
    const reads = [];
    catalog.getSession = async (id) => { reads.push(id); return { title: "My items", parentSessionId: null }; };
    catalog.getSessionEventsBefore = async (id) => { reads.push(`events:${id}`); return [{ data: { content: "who am I?" } }]; };
    const delegation = mod.createIdentityUserDelegation({ catalog, env: fullEnv(), fetch: async () => new Response("{}"),
        brokerOptions: { approvalTimeoutMs: 5, pollMs: 1, sleep: async () => {} }, log: () => {} });
    const tool = stubExampleRest({ mi: [] });
    mod.attachIdentityToolDelegates([tool], delegation);
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "root" });
    assert.match(resultText(await guarded.handler({ path: `items/42?secret=${QUERY_CANARY}#frag` }, { sessionId: "sdk-internal" })), /IDENTITY_TOKEN_APPROVAL_TIMEOUT/);
    const data = catalog.events[0].evs[0].data;
    assert.equal(data.toolName, TOOL);
    assert.equal(data.resource, FIXTURE_RESOURCE_KEY);
    assert.equal(data.provider, LABEL, "the resource's display name");
    assert.equal(data.target, "items");
    assert.equal(data.maskedCall, "GET /items/{id}");
    assert.equal(data.baseUrl, ITEM_URL, "scheme, host and path only");
    assert.ok(!JSON.stringify(catalog.events).includes(QUERY_CANARY), "no query string in the event");
    for (const field of ["askingSessionTitle", "promptExcerpt", "parentSessionId", "parentSessionTitle", "httpPath", "httpRoute", "url", "describe"]) {
        assert.equal(data[field], undefined, field);
    }
    assert.deepEqual(reads, [], "no title or prompt is read for the approval");

    // A description that fails the character checks is dropped: the path is masked and no target is shown.
    const { identityTokenCallContext } = await loadBroker();
    const ctx = identityTokenCallContext({ displayName: LABEL }, { toolName: TOOL, httpMethod: "GET", httpPath: "/items/42",
        url: `${ITEM_URL}?x=${QUERY_CANARY}`, describe: { routeTemplate: "/items/42?x=1", target: "two words" } });
    assert.equal(ctx.maskedCall, "GET /{value}/{value}");
    assert.equal(ctx.target, undefined);
    assert.equal(ctx.baseUrl, ITEM_URL);
});

// ── Both session modes through the guard (owner contract: same tool, same result shape) ──

async function delegationFrom(s, logs = []) {
    const mod = await loadMod();
    return mod.createIdentityUserDelegation({
        catalog: wiringCatalog((id) => s.resolveIdentity(id)), env: fullEnv(),
        broker: { getToken: (r) => s.fakeBroker.getToken(r), ...(typeof s.fakeBroker.assertCurrent === "function" ? { assertCurrent: (l) => s.fakeBroker.assertCurrent(l) } : {}) },
        fetch: (...a) => s.fakeFetch(...a), log: (m) => logs.push(m),
    });
}

test("MODE-01 regular session: the tool runs unchanged with its own credential; no broker, no context", async () => {
    const mod = await loadMod();
    const s = setup();
    const calls = { mi: [] };
    const tool = stubExampleRest(calls);
    const inner = tool.handler;
    tool.handler = async (args, invocation) => {
        assert.equal(mod.currentIdentityUserFetch(), null, "managed sessions expose no user fetch");
        return inner(args, invocation);
    };
    assert.equal(mod.attachIdentityToolDelegates([tool], await delegationFrom(s)), 1);
    const r = await tool.handler({ path: "items/42" }, { sessionId: "managed-1" });
    assert.equal(calls.mi.length, 1);
    nothing(s, "regular");
    assert.equal(r.body.user.id, "cluster-mi");
});

test("MODE-02 Run-as-me session with a token: the tool sends the owner's delegated token only; same result shape as regular", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    const s = setup();
    const logs = [];
    const calls = { mi: [] };
    const tool = stubExampleRest(calls);
    let ctxKeys = null;
    const inner = tool.handler;
    tool.handler = async (args, i) => {
        const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
        if (ctx) {
            ctxKeys = { keys: Object.keys(ctx).sort(), frozen: Object.isFrozen(ctx) };
            assert.equal(mod.currentIdentityUserFetch(), ctx.userFetch);
            await Promise.resolve().then(() => assert.equal(
                mod.currentIdentityUserFetch(), ctx.userFetch, "nested async helpers retain the trusted accessor",
            ));
            assert.equal(i.identity.mode, "user");
            assert.equal(i.identity.userFetch, ctx.userFetch);
            assert.equal(Object.isFrozen(i.identity), true);
        }
        return inner(args, i);
    };
    mod.attachIdentityToolDelegates([tool], await delegationFrom(s, logs));
    const regular = await tool.handler({ path: "items/42" }, { sessionId: "managed-1" });
    assert.equal(ctxKeys, null, "no context in a regular session");
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
    const r = await guarded.handler({ path: "items/42" }, {
        sessionId: "sdk-internal", toolName: "spoofed_name", identity: { mode: "user", userFetch: "spoofed" },
    });
    assert.deepEqual(ctxKeys, { keys: ["getToken", "identity", "mode", "userFetch"], frozen: true });
    assert.equal(calls.mi.length, 1, "only the regular call used the stamp credential");
    assert.equal(s.calls.broker.length, 1);
    assert.equal(s.calls.broker[0].call.toolName, TOOL, "the tool's own name is bound, not the invocation's");
    assert.equal(s.calls.broker[0].sessionId, "child-1");
    assert.equal(s.calls.fetch[0].headers.get("authorization"), `Bearer ${CANARY}`);
    assert.equal(r.body.user.id, "user-alice");
    assert.deepEqual(Object.keys(r).sort(), Object.keys(regular).sort(), "identical result schema in both modes");
    assert.ok(!resultText(r).includes(CANARY));
    assert.ok(!resultText(r).includes("user-delegated") && !/Identity:/.test(resultText(r)), "no identity label in the tool result");
    assert.deepEqual(logs, [`[identity] ${TOOL} identity=user-delegated resource=${FIXTURE_RESOURCE_KEY} session=child-1 status=200`]);
});

test("MODE-03 Run-as-me session with no or a failed token: an error, and no stamp-credential call", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    for (const broker of [
        { async getToken() { throw Object.assign(new Error("no"), { code: "IDENTITY_TOKEN_APPROVAL_DENIED" }); }, async assertCurrent() {} },
        { async getToken() { throw new Error("store down"); }, async assertCurrent() {} },
        { async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() - 1 }; }, async assertCurrent() {} },
        { async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 60_000 }; } },
    ]) {
        const s = setup({ broker });
        const calls = { mi: [] };
        const tool = stubExampleRest(calls);
        mod.attachIdentityToolDelegates([tool], await delegationFrom(s));
        const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
        const r = await guarded.handler({ path: "items/42" }, {});
        assert.match(resultText(r), new RegExp(`ERROR: ${TOOL} GET .* failed: IDENTITY_[A-Z_]+: `));
        assert.ok(!resultText(r).includes(CANARY));
        assert.equal(calls.mi.length, 0, "never the deployment's own credentials");
        assert.equal(s.calls.fetch.length, 0);
    }
});

test("MODE-04 Run-as-me session without a trusted delegate: the tool refuses with the existing refusal shape and never runs", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    const calls = { mi: [] };
    const trusted = (await delegationFrom(setup())).delegate;
    const undeclared = stubExampleRest(calls);
    delete undeclared.identityCredential;
    undeclared.identityDelegate = trusted;
    const candidates = [
        stubExampleRest(calls),
        Object.assign(stubExampleRest(calls), { identityDelegate: (h) => h }),
        Object.assign(stubExampleRest(calls), { identityDelegate: (h) => async (a, i) => mod.identityToolContextStorage().run({ mode: "user", userFetch: async () => new Response("{}") }, () => h(a, i)) }),
        undeclared,
    ];
    for (const tool of candidates) {
        const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
        const r = await guarded.handler({ path: "items/42" }, {});
        assert.equal(r.resultType, "failure");
        assert.equal(r.code, "IDENTITY_SESSION_DENIED");
        assert.match(r.textResultForLlm, new RegExp(`^IDENTITY_SESSION_DENIED: Tool ${TOOL} cannot use your sign-in`));
        assert.match(r.textResultForLlm, /Next: ask an administrator to turn on user tokens, or use a regular session \(it uses the deployment's own credentials, not your sign-in\)\.$/);
    }
    assert.equal(calls.mi.length, 0);
});

test("MODE-05 after Allow, the service rejecting the owner's token (401) is returned as is: one request, no retry, never the cluster identity", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    const rejected = { message: "E401: The user is not authorized to access this resource.", typeKey: "UnauthorizedRequestException" };
    const s = setup({ response: { status: 401, body: rejected } });
    const logs = [];
    const calls = { mi: [] };
    const tool = stubExampleRest(calls);
    mod.attachIdentityToolDelegates([tool], await delegationFrom(s, logs));
    const [guarded] = sessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: "child-1" });
    const r = await guarded.handler({ path: "items/42" }, {});
    assert.equal(r.status, 401);
    assert.equal(r.ok, false);
    assert.match(r.body.message, /^E401: /);
    assert.equal(s.calls.broker.length, 1);
    assert.equal(s.calls.fetch.length, 1, "one request, no retry");
    assert.equal(s.calls.fetch[0].headers.get("authorization"), `Bearer ${CANARY}`, "only the owner's token was sent");
    assert.equal(calls.mi.length, 0, "never the deployment's own credentials");
    assert.ok(!resultText(r).includes(CANARY));
    assert.deepEqual(logs, [`[identity] ${TOOL} identity=user-delegated resource=${FIXTURE_RESOURCE_KEY} session=child-1 status=401`]);
});

test("MODE-06 attach rules: one tool per name per batch, a stamp tool is refused in a Run-as-me session, a platform name never becomes a user tool", async () => {
    const mod = await loadMod();
    const sessions = await loadSessions();
    const policy = await loadPolicy();
    const s = setup();
    const delegation = await delegationFrom(s);
    const first = { name: "example_dup_tool", identityCredential: "user", handler: async () => "a" };
    const second = { name: "example_dup_tool", identityCredential: "user", handler: async () => "b", identityDelegate: delegation.delegate };
    const unmarked = { name: "example_plain_tool", handler: async () => "ran" };
    assert.equal(mod.attachIdentityToolDelegates([first, second, unmarked], delegation), 1);
    assert.equal(typeof first.identityDelegate, "function");
    assert.equal(sessions.trustedIdentityDelegateBinding(first.identityDelegate), "user-fetch-v1");
    assert.equal(second.identityDelegate, undefined, "a second tool with the same name gets nothing");
    assert.equal(unmarked.identityDelegate, undefined);

    // A stamp tool: offered nowhere as the user; refused in a Run-as-me session without running.
    let stampRan = 0;
    const stamp = { name: "example_stamp_tool", identityCredential: "stamp", handler: async () => { stampRan++; return "stamp"; } };
    assert.equal(mod.attachIdentityToolDelegates([stamp], delegation), 0);
    assert.equal(stamp.identityDelegate, undefined);
    assert.equal(policy.toolCredentialClass("example_stamp_tool"), "stamp");
    const [gs] = sessions.guardIdentitySessionToolHandlers([stamp], { durableSessionId: "child-1" });
    const rs = await gs.handler({}, {});
    assert.equal(rs.code, "IDENTITY_USER_AUTH_UNAVAILABLE");
    assert.match(rs.textResultForLlm, /Tool example_stamp_tool cannot run with this identity/);
    assert.equal(stampRan, 0);
    assert.equal(await stamp.handler({}, {}), "stamp", "a regular session runs it unchanged");

    // A platform name cannot be promoted by a declaration.
    const facts = { name: "store_fact", identityCredential: "user", handler: async () => "x" };
    assert.equal(mod.attachIdentityToolDelegates([facts], delegation), 0);
    assert.equal(facts.identityDelegate, undefined);
    assert.ok(!sessions.isIdentityOwnerTokenTool("store_fact"));

    // A user tool on a worker with no delegation is still an owner-token tool, and the guard refuses it without running it.
    let ran = 0;
    const noDelegate = { name: "example_nodelegate_tool", identityCredential: "user", handler: async () => { ran++; return "ran"; } };
    assert.equal(mod.attachIdentityToolDelegates([noDelegate], null), 0);
    assert.ok(sessions.isIdentityOwnerTokenTool("example_nodelegate_tool"));
    const [g2] = sessions.guardIdentitySessionToolHandlers([noDelegate], { durableSessionId: "child-1" });
    assert.equal((await g2.handler({}, {})).code, "IDENTITY_SESSION_DENIED");
    assert.equal(ran, 0);
    nothing(s, "attach rules");
});

// ── Dispatch: abort, generation check, expiry, size, timeout, rate ──

test("UF-ABORT the caller's signal reaches the request: aborted before send means nothing is sent; abort in flight cancels it", async () => {
    const pre = setup();
    const ac = new AbortController();
    ac.abort();
    const e0 = await rejectsWith((await userFetchFor(pre))(REQ, ITEM_URL, { signal: ac.signal }), "IDENTITY_DELEGATED_REQUEST_FAILED");
    assert.match(e0.message, /cancelled; nothing was sent/);
    nothing(pre, "pre-aborted");

    const mid = setup();
    const ac2 = new AbortController();
    mid.fakeBroker = { async getToken() { ac2.abort(); return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000 }; }, async assertCurrent() {} };
    await rejectsWith((await userFetchFor(mid))(REQ, ITEM_URL, { signal: ac2.signal }), "IDENTITY_DELEGATED_REQUEST_FAILED");
    assert.equal(mid.calls.fetch.length, 0, "aborted while the token was fetched: not sent");

    // An abort while the owner has not answered yet ends that wait, for a request and for a token.
    for (const call of ["fetch", "token"]) {
        const wait = setup();
        const ac = new AbortController();
        let ended = false;
        wait.fakeBroker = { getToken: (r) => new Promise((_resolve, reject) => {
            r.signal.addEventListener("abort", () => { ended = true; reject(new Error("wait ended")); });
            ac.abort();
        }), async assertCurrent() {} };
        const run = call === "fetch" ? (await userFetchFor(wait))(REQ, ITEM_URL, { signal: ac.signal }) : (await getTokenFor(wait))(REQ, { signal: ac.signal });
        await rejectsWith(run, "IDENTITY_DELEGATED_REQUEST_FAILED");
        assert.ok(ended, `${call}: the wait ended`);
        assert.equal(wait.calls.fetch.length, 0);
    }

    const s = setup();
    const ac3 = new AbortController();
    let seenSignal;
    s.fakeFetch = (_url, init) => new Promise((_resolve, reject) => {
        seenSignal = init.signal;
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        ac3.abort();
    });
    const e = await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { signal: ac3.signal }), "IDENTITY_DELEGATED_REQUEST_FAILED");
    assert.ok(seenSignal.aborted, "the in-flight request is cancelled");
    assert.ok(!e.message.includes(CANARY));
});

test("UF-RACE the generation check is the last step before dispatch: a revoke it reports sends nothing, and a broker without the check is refused", async () => {
    const order = [];
    const ok = setup();
    ok.fakeBroker = {
        async getToken() { order.push("getToken"); return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        async assertCurrent(lease) { order.push(`check:${lease?.id}`); },
    };
    const okFetch = ok.fakeFetch;
    ok.fakeFetch = async (...a) => { order.push("fetch"); return okFetch(...a); };
    const okIdentity = ok.resolveIdentity;
    ok.resolveIdentity = async (id) => { order.push("identity"); return okIdentity(id); };
    await (await userFetchFor(ok))(REQ, ITEM_URL);
    assert.deepEqual(order.slice(order.indexOf("getToken")), ["getToken", "identity", "check:L", "fetch"]);
    order.length = 0;
    await (await getTokenFor(ok))(REQ);
    assert.deepEqual(order.slice(order.indexOf("getToken")), ["getToken", "identity", "check:L"]);

    const revoked = setup({ broker: {
        async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        async assertCurrent() { throw Object.assign(new Error(`revoked ${CANARY}`), { code: "IDENTITY_TOKEN_REVOKED" }); },
    } });
    await rejectsWith((await userFetchFor(revoked))(REQ, ITEM_URL), "IDENTITY_TOKEN_REVOKED");
    assert.equal(revoked.calls.fetch.length, 0, "nothing is sent after a revoke");

    const odd = setup({ broker: {
        async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        async assertCurrent() { throw new Error(`db ${CANARY}`); },
    } });
    await rejectsWith((await userFetchFor(odd))(REQ, ITEM_URL), "IDENTITY_TOKEN_UNAVAILABLE");
    assert.equal(odd.calls.fetch.length, 0);

    const noCheck = setup({ broker: { async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000 }; } } });
    await rejectsWith((await userFetchFor(noCheck))(REQ, ITEM_URL), "IDENTITY_TOKEN_UNAVAILABLE");
    assert.equal(noCheck.calls.fetch.length, 0);
});

test("UF-ABORT-CHECK an abort while the generation check is awaited sends nothing", async () => {
    const s = setup();
    const ac = new AbortController();
    s.fakeBroker = {
        async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "L" } }; },
        // The check still reports the lease current; the caller aborts while it runs.
        async assertCurrent() { await new Promise((r) => setTimeout(r, 5)); ac.abort(); await new Promise((r) => setTimeout(r, 5)); },
    };
    const err = await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { signal: ac.signal }), "IDENTITY_DELEGATED_REQUEST_FAILED");
    assert.match(err.message, /cancelled; nothing was sent/);
    assert.equal(s.calls.fetch.length, 0, "no fetch after an abort during the check");
});

test("UF-EXPIRY a token that expires while the dispatch check runs is not sent", async () => {
    const s = setup({ broker: {
        async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 40, lease: {} }; },
        async assertCurrent() { await new Promise((resolve) => setTimeout(resolve, 80)); },
    } });
    await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL), "IDENTITY_SIGNIN_EXPIRED");
    assert.equal(s.calls.fetch.length, 0);
});

test("UF-SIZE a response over the cap is stopped while streaming, before it is buffered; a declared length over the cap is not read", async () => {
    const CAP = 1_048_576;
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
        const err = await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { maxResponseBytes: CAP }), "IDENTITY_DELEGATED_RESPONSE_TOO_LARGE");
        assert.match(err.message, new RegExp(`larger than ${CAP} bytes, so it was not read`));
        assert.ok(state.pulled <= CAP + 2 * CHUNK, `stopped early: pulled ${state.pulled}`);
        assert.ok(state.cancelled, "the stream is cancelled");
        assert.ok(signal.aborted, "the request is aborted");
    }
    {
        const s = setup();
        const { state, response } = streamed({ "content-length": String(5 * CAP) });
        s.fakeFetch = async (url) => { s.calls.fetch.push({ url: String(url) }); return response; };
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { maxResponseBytes: CAP }), "IDENTITY_DELEGATED_RESPONSE_TOO_LARGE");
        assert.equal(state.pulled, 0);
    }
    {
        // A cap above the default is clamped to the default (16 MiB).
        const s = setup();
        const { state, response } = streamed({ "content-length": String(17 * CAP) });
        s.fakeFetch = async (url) => { s.calls.fetch.push({ url: String(url) }); return response; };
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { maxResponseBytes: 1024 * CAP }), "IDENTITY_DELEGATED_RESPONSE_TOO_LARGE");
        assert.equal(state.pulled, 0);
    }
    {
        // With no cap given, the default applies while streaming.
        const s = setup();
        const { state, response } = streamed();
        s.fakeFetch = async (url) => { s.calls.fetch.push({ url: String(url) }); return response; };
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL), "IDENTITY_DELEGATED_RESPONSE_TOO_LARGE");
        assert.ok(state.pulled <= 16 * CAP + 2 * CHUNK && state.cancelled);
    }
    {
        // Exactly the cap is returned whole, with status and headers kept.
        const s = setup();
        const full = "x".repeat(CAP);
        s.fakeFetch = async (url) => { s.calls.fetch.push({ url: String(url) }); return new Response(full, { status: 203, headers: { "content-type": "application/json" } }); };
        const res = await (await userFetchFor(s))(REQ, ITEM_URL, { maxResponseBytes: CAP });
        assert.equal(res.status, 203);
        assert.equal(res.headers.get("content-type"), "application/json");
        assert.equal((await res.text()).length, CAP);
    }
});

test("UF-TIMEOUT a request or a body read past the timeout is cancelled with a coded error", async () => {
    const hang = (s) => {
        s.fakeFetch = (url, init) => new Promise((_resolve, reject) => {
            s.calls.fetch.push({ url: String(url) });
            init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
    };
    {
        const s = setup();
        hang(s);
        const t0 = Date.now();
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { timeoutMs: 30 }), "IDENTITY_DELEGATED_REQUEST_FAILED");
        assert.ok(Date.now() - t0 < 5_000);
        assert.equal(s.calls.fetch.length, 1);
    }
    {
        // The worker's own timeout applies when the tool names none.
        const s = setup();
        hang(s);
        await rejectsWith((await userFetchFor(s, { timeoutMs: 30 }))(REQ, ITEM_URL), "IDENTITY_DELEGATED_REQUEST_FAILED");
    }
    {
        // The headers arrived, the body stalls: the timeout still cancels the read.
        const s = setup();
        s.fakeFetch = async (url, init) => {
            s.calls.fetch.push({ url: String(url) });
            let ctl;
            const body = new ReadableStream({ start(c) { ctl = c; c.enqueue(new Uint8Array(8)); } });
            init.signal.addEventListener("abort", () => ctl.error(new DOMException("aborted", "AbortError")));
            return new Response(body, { status: 200 });
        };
        await rejectsWith((await userFetchFor(s))(REQ, ITEM_URL, { timeoutMs: 30 }), "IDENTITY_DELEGATED_REQUEST_FAILED");
    }
});

test("UF-RATE a per-session rate limit refuses before the token is asked, with the retry-after time", async () => {
    const s = setup();
    const userFetch = await userFetchFor(s);
    const rateLimit = { key: "items", calls: 3, windowMs: 60_000 };
    for (let i = 0; i < 3; i++) await userFetch(REQ, ITEM_URL, { rateLimit });
    const err = await rejectsWith(userFetch(REQ, ITEM_URL, { rateLimit }), "IDENTITY_RATE_LIMITED");
    assert.match(err.message, /^IDENTITY_RATE_LIMITED: Too many calls: at most 3 in 60 seconds in one session\. Retry after \d+ seconds; nothing was sent\.$/);
    assert.ok(Number.isInteger(err.retryAfterSeconds) && err.retryAfterSeconds >= 1 && err.retryAfterSeconds <= 60, String(err.retryAfterSeconds));
    assert.equal(s.calls.broker.length, 3);
    assert.equal(s.calls.fetch.length, 3);
    // A call without a limit, another key and another session are not counted against it.
    await userFetch(REQ, ITEM_URL);
    await userFetch(REQ, ITEM_URL, { rateLimit: { ...rateLimit, key: "other" } });
    const makeFor = await makeFetch(s);
    await makeFor(inv("child-2"))(REQ, ITEM_URL, { rateLimit });
    assert.equal(s.calls.fetch.length, 6);
    // The limit is per session even for a new userFetch of the same worker path.
    await rejectsWith(makeFor(inv("child-2"))(REQ, ITEM_URL, { rateLimit: { ...rateLimit, calls: 1 } }), "IDENTITY_RATE_LIMITED");
});


test("UF-STEPA the owner's token is used only while the session's stored identity resolves to a registered owner-bound broker identity", async (t) => {
    const reg = await import("../../dist/identity-registry.js");
    t.after(() => useRunAsMeRegistry());
    // Each registered name carries its own provider's built-in pin; an unregistered or custom-provider name has none.
    const PINS = { cluster: "ambient", me: "owner-token-broker" };
    const tree = (identity) => async () => ({ mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity,
        ...(PINS[identity] ? { binding: PINS[identity] } : {}) });
    // A deployment whose owner-bound identity is "me": a removed name, an unregistered name, or a re-providered one
    // refuses with no broker or transport call; the current name proceeds.
    reg.resetIdentityRegistryForTests();
    reg.registerIdentity({ id: "cluster", label: "As Cluster", provider: reg.ambientProvider(), default: true });
    reg.registerIdentity({ id: "me", label: "As Me", provider: reg.ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    reg.registerIdentity({ id: "partner", label: "Partner", provider: { id: "partner", getToken: async () => "x" }, policy: { ownerBound: true, sharing: "private" } });
    reg.declareNoInteractionPolicy();
    reg.sealIdentityRegistry({ env: {} });
    for (const stale of ["removed-identity", "cluster", "partner", "@legacy-unbound-orphan"]) {
        const s = setup();
        await rejectsWith((await userFetchFor(s, { resolveIdentity: tree(stale) }))(REQ, ITEM_URL), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        nothing(s, stale);
    }
    // BC13 (3a-1): the pinned provider decides. The right name with another pin, no pin, a legacy or a custom key refuses
    // before any broker or transport call; the broker is never replaced by an ambient credential.
    for (const pin of ["ambient", null, "legacy:owner-token-broker", `custom:${"b".repeat(64)}`]) {
        const s = setup();
        const pinned = async () => ({ mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "me", binding: pin });
        await rejectsWith((await userFetchFor(s, { resolveIdentity: pinned }))(REQ, ITEM_URL), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        nothing(s, `me with pin ${pin}`);
    }
    const s = setup();
    await (await userFetchFor(s, { resolveIdentity: tree("me") }))(REQ, ITEM_URL);
    assert.equal(s.calls.broker.length, 1, "the current registered owner-bound identity proceeds");
});


test("UF-STEPA-2 a session deleted (or rebound) after admission sends nothing: the dispatch check reads it again", async () => {
    for (const change of ["deleted", "other-root", "other-identity"]) {
        const s = setup();
        let reads = 0;
        const resolveIdentity = async () => {
            reads++;
            if (reads === 1) return { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" };
            if (change === "deleted") return null;
            if (change === "other-root") return { mode: "user", rootSessionId: "root-2", provider: OWNER.provider, subject: OWNER.subject };
            return { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "someone-else" };
        };
        await rejectsWith((await userFetchFor(s, { resolveIdentity }))(REQ, ITEM_URL), "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
        assert.equal(s.calls.fetch.length, 0, `${change}: zero transport dispatch`);
        assert.ok(reads >= 2, `${change}: the session was read again before dispatch`);
    }
});
