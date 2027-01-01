/**
 * As Me plumbing: a tool that sends its own request gets the owner's token through the identity tool context's
 * getToken, after the same checks userFetch makes before it sends (the owner's own Run-as-me session, a registered
 * owner-bound identity, the broker's dispatch check). A refusal throws a coded error, asks nothing more and never falls
 * back to another identity. The delegate also tells the tool its tree's logical identity.
 *
 * Run: node --test test/unit/identity-user-get-token.test.mjs (after npm run build)
 */
import test from "node:test";
import assert from "node:assert/strict";

import { fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const loadMod = () => import("../../dist/identity-user-fetch.js");
const TOKEN = "CANARY-eyJ0eXAiOiJKV1Qi.get-token.sig";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ENV = Object.freeze({ ...fixtureKeyProviderEnv() });
const REQ = Object.freeze({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/items/{id}", target: "items", readOnly: true } });
const URL_ = `https://${FIXTURE_RESOURCE_HOST}/items/42`;

function setup({ getToken, assertCurrent, identities } = {}) {
    const calls = { broker: [], checks: [], resolve: [] };
    const broker = {
        getToken: getToken ?? (async (req) => { calls.broker.push(req); return { token: TOKEN, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; }),
        assertCurrent: assertCurrent ?? (async (lease) => { calls.checks.push(lease); }),
    };
    const resolveIdentity = async (sessionId) => {
        calls.resolve.push(sessionId);
        const rows = identities ?? { "child-1": { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" } };
        return rows[sessionId] ?? { mode: "default", rootSessionId: sessionId, provider: null, subject: null, identity: "default", binding: "ambient" };
    };
    return { calls, broker, resolveIdentity };
}

async function access(s) {
    const { createIdentityUserAccess } = await loadMod();
    return createIdentityUserAccess({ broker: s.broker, resolveIdentity: s.resolveIdentity, env: ENV, log: () => {} });
}

const inv = (durableSessionId = "child-1") => ({ durableSessionId, toolName: "example_rest" });

test("getToken returns the owner's bearer token after the dispatch check, for the call's resource", async () => {
    const s = setup();
    const getToken = (await access(s)).getTokenFor(inv());
    const at = await getToken(REQ, { method: "GET", url: URL_ });
    assert.equal(at.token, TOKEN);
    assert.ok(at.expiresOnTimestamp > Date.now());
    assert.equal(s.calls.broker.length, 1);
    assert.equal(s.calls.broker[0].owner.subject, OWNER.subject);
    assert.equal(s.calls.broker[0].call.httpMethod, "GET");
    assert.deepEqual(s.calls.checks, [{ id: "lease-1" }], "the dispatch check ran before the token was handed out");
});

test("getToken refuses outside the owner's Run-as-me session: nothing asked, no fallback", async () => {
    const s = setup();
    const getToken = (await access(s)).getTokenFor(inv("default-session"));
    await assert.rejects(getToken(REQ), (err) => err.code === "IDENTITY_TOKEN_NOT_IDENTITY_TREE" && !String(err.message).includes(TOKEN));
    assert.equal(s.calls.broker.length, 0);
});

test("getToken refuses an unconfigured audience before asking the broker", async () => {
    const s = setup();
    const getToken = (await access(s)).getTokenFor(inv());
    await assert.rejects(getToken({ audience: "https://not-configured.example" }), (err) => /IDENTITY_TOKEN_(RESOURCE_UNKNOWN|PROFILE_UNCONFIGURED)/.test(err.code));
    assert.equal(s.calls.broker.length, 0);
});

test("a failed dispatch check hands out no token", async () => {
    const s = setup({ assertCurrent: async () => { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); } });
    const getToken = (await access(s)).getTokenFor(inv());
    await assert.rejects(getToken(REQ), (err) => typeof err.code === "string" && err.code.startsWith("IDENTITY_") && !String(err.message).includes(TOKEN));
});

test("a broker refusal is coded and carries no token; sign-in pending keeps its approval link", async () => {
    const s = setup({ getToken: async () => { throw Object.assign(new Error("pending"), { code: "IDENTITY_SIGNIN_PENDING", approvalUrl: "https://portal.example/approve/1", expiresAt: Date.now() + 60_000 }); } });
    const getToken = (await access(s)).getTokenFor(inv());
    await assert.rejects(getToken(REQ), (err) => err.code === "IDENTITY_SIGNIN_PENDING" && err.approvalUrl === "https://portal.example/approve/1");
});

test("a non-https target is refused before asking the broker", async () => {
    const s = setup();
    const getToken = (await access(s)).getTokenFor(inv());
    await assert.rejects(getToken(REQ, { url: "http://plain.example/x" }), (err) => err.code === "IDENTITY_DELEGATED_URL_INVALID");
    assert.equal(s.calls.broker.length, 0);
});

test("the session must still be the same owner's when the token is handed out", async () => {
    let n = 0;
    const s = setup();
    const userRow = { mode: "user", rootSessionId: "root-1", provider: OWNER.provider, subject: OWNER.subject, identity: "user", binding: "owner-token-broker" };
    s.resolveIdentity = async () => (n++ === 0 ? userRow : { ...userRow, subject: "oid-mallory" });
    const getToken = (await access(s)).getTokenFor(inv());
    await assert.rejects(getToken(REQ), (err) => err.code === "IDENTITY_TOKEN_NOT_IDENTITY_TREE");
});

test("the worker's delegate gives the tool its tree's logical identity and a getToken bound to the call", async () => {
    const { createIdentityUserDelegation, attachIdentityToolDelegates } = await loadMod();
    const s = setup();
    const catalog = {
        identityTokenStore: () => ({}),
        recordEvents: async () => {},
        getSessionIdentity: async (sessionId) => s.resolveIdentity(sessionId),
    };
    const delegation = createIdentityUserDelegation({ catalog, env: { ...ENV, PILOTSWARM_IDENTITY_SESSIONS: "1" }, broker: s.broker, log: () => {} });
    assert.ok(delegation, "delegation enabled");
    const seen = [];
    const tool = { name: "example_get_token", identityCredential: "user", handler: async (_args, invocation) => {
        const context = globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore();
        seen.push({ identity: context.identity, fromInvocation: invocation.identity.identity });
        const at = await context.getToken(REQ, { method: "GET", url: URL_ });
        return { ok: at.token === TOKEN };
    } };
    attachIdentityToolDelegates([tool], delegation);
    const result = await tool.identityDelegate(tool.handler, "child-1")({}, { durableSessionId: "child-1" });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(seen, [{ identity: "user", fromInvocation: "user" }]);
    assert.equal(s.calls.broker[0].call.toolName, "example_get_token");
});
