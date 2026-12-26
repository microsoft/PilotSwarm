/**
 * One audit row for every tool call made as the user, written by the worker's single delegation.
 *
 * With PILOTSWARM_IDENTITY_TOOL_AUDIT=on the trusted delegate writes one identity_tool_calls row per call, keyed
 * by the session whose tool ran: a chat call of a user-credential tool, a chat call of a second tool on a second
 * resource, an agent-step child's call, a Workflow script step's call (with its run and step) and a refused call.
 * Off (or unset) writes no row for any source. A malformed value fails the worker's startup with a clear error. No
 * row holds a token, argument or result. Synthetic values only.
 *
 * Run: node --test test/unit/identity-tool-audit.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, storedBearerCredential } from "../support/identity-token-fixture.mjs";
import { useRunAsMeRegistry, withIdentityRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const loadAudit = () => import("../../dist/identity-tool-audit.js");
const loadTool = () => import("../../dist/identity-user-fetch.js");
const loadSessions = () => import("../../dist/identity-sessions.js");
const loadWorker = () => import("../../dist/worker.js");

const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJpdGVtcy5yZWFkIn0.CANARY-audit-canary-sig";
const SECRET_QUERY = "events | where Secret == 'q-canary-4410' | take 1";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ROOT = "root-1";
const CHILD = "child-1";
const WF_SESSION = "wf-session-1";
const SETTING = "PILOTSWARM_IDENTITY_TOOL_AUDIT";
/** A second fictional resource, so a row names the resource the call used. */
const OTHER_KEY = "other-api";
const OTHER_RESOURCE = "api://other-api";
const REST_URL = `https://${FIXTURE_RESOURCE_HOST}/contoso/me`;
const QUERY_URL = "https://query.example.test/v2/query";
const QUERY_BODY = JSON.stringify({ db: "Samples", q: SECRET_QUERY });

const baseEnv = () => ({
    ...fixtureKeyProviderEnv(),
    PILOTSWARM_IDENTITY_SESSIONS: "1",
    PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({
        [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE },
        [OTHER_KEY]: { provider: "entra", displayName: "Other API", resource: OTHER_RESOURCE },
    }),
});

function tokenStore() {
    const tokens = new Map();
    const k = (root, resource, owner) => JSON.stringify([root, resource, owner.provider, owner.subject]);
    return {
        tokens, k,
        async getStoredToken(root, resource, owner) { const row = tokens.get(k(root, resource, owner)); return row ? { ...row, generation: 0, ownerGeneration: 0 } : null; },
        async isCurrent({ generation, ownerGeneration }) { return generation === 0 && ownerGeneration === 0; },
        async putStoredToken(row) { tokens.set(k(row.rootSessionId, row.resource, row.owner), { envelope: row.envelope, expiresAt: row.expiresAt }); return true; },
        async revokeStoredToken(root, resource, owner) { return tokens.delete(k(root, resource, owner)); },
        async evictStoredToken() { return false; },
        async createRequest() { return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
}

/** A token store that already holds the owner's sealed tokens for both resources of the tree. */
async function warmTokenStore() {
    const store = tokenStore();
    for (const resource of [FIXTURE_RESOURCE_KEY, OTHER_KEY]) {
        const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
            purpose: "cache", rootSessionId: ROOT, resource, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
        }, CANARY, storedBearerCredential(resource, baseEnv().PILOTSWARM_IDENTITY_TOKEN_RESOURCES));
        store.tokens.set(store.k(ROOT, resource, OWNER), { envelope, expiresAt: Date.now() + 3_600_000 });
    }
    return store;
}

/** The services answer 200. Every request is recorded. */
function serviceFetch(sent) {
    return async (input) => {
        const url = String(typeof input === "string" ? input : input?.url ?? input);
        sent.push(url);
        return new Response(JSON.stringify({ user: { id: "user-alice" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
}

const ctx = () => globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore();
const restTool = () => ({
    name: "example_rest", identityCredential: "user",
    handler: async (args) => {
        try {
            const res = await ctx().userFetch({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/{account}/me", target: "contoso", readOnly: true } },
                args?.url ?? REST_URL, { headers: args?.headers });
            return { status: res.status };
        } catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
    },
});
const queryTool = () => ({
    name: "example_query", identityCredential: "user",
    handler: async () => {
        try {
            const res = await ctx().userFetch({ audience: OTHER_RESOURCE, describe: { routeTemplate: "/v2/query", readOnly: true } },
                QUERY_URL, { method: "POST", body: QUERY_BODY, headers: { "content-type": "application/json" } });
            return { status: res.status };
        } catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
    },
});

/** The worker's delegation, as worker.ts builds it, with an audit table that is a memory store. */
async function wire({ setting, withAuditStore = true } = {}) {
    const audit = await loadAudit();
    const tool = await loadTool();
    const auditStore = audit.createMemoryIdentityToolCallStore();
    const tokens = await warmTokenStore();
    const catalog = {
        identityTokenStore: () => tokens,
        recordEvents: async () => {},
        getSessionIdentity: async (sessionId) => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, sessionId, identity: "user", binding: "owner-token-broker" }),
        ...(withAuditStore ? { identityToolCallStore: () => auditStore } : {}),
    };
    const env = baseEnv();
    if (setting !== undefined) env[SETTING] = setting;
    const sent = [];
    const delegation = tool.createIdentityUserDelegation({ catalog, env, fetch: serviceFetch(sent), log: () => {} });
    const tools = [restTool(), queryTool()];
    if (delegation) tool.attachIdentityToolDelegates(tools, delegation);
    return { delegation, auditStore, sent, rest: tools[0], query: tools[1] };
}

/** One call from each source: chat rest, chat query, agent-step child rest, script step rest. */
async function callEverySource(w) {
    const sessions = await loadSessions();
    const [chatRest, chatQuery] = sessions.guardIdentitySessionToolHandlers([w.rest, w.query], { durableSessionId: ROOT });
    const [childRest] = sessions.guardIdentitySessionToolHandlers([w.rest], { durableSessionId: CHILD });
    const scriptRest = sessions.openIdentityOwnerTokenTool(w.rest, WF_SESSION, { workflow: { runId: "run-1", nodeExecutionId: "ne-1", step: 3 } });
    return {
        chatRest: await chatRest.handler({}, { sessionId: "sdk-internal" }),
        chatQuery: await chatQuery.handler({}, { sessionId: "sdk-internal", toolName: "example_query" }),
        childRest: await childRest.handler({}, { sessionId: "sdk-internal" }),
        scriptRest: await scriptRest.handler({}, { sessionId: "sdk-internal" }),
    };
}

const noSecrets = (rows) => {
    const text = JSON.stringify(rows);
    for (const s of [CANARY, "q-canary-4410", "Bearer", "user-alice"]) assert.ok(!text.includes(s), `no ${s} in a row`);
};

test("on: chat, second-resource chat, agent-step child and script step calls each add exactly one settled row", async () => {
    const w = await wire({ setting: "on" });
    assert.ok(w.delegation?.audit, "the delegation carries the one writer");
    const sessions = await loadSessions();
    const [chatRest, chatQuery] = sessions.guardIdentitySessionToolHandlers([w.rest, w.query], { durableSessionId: ROOT });
    const [childRest] = sessions.guardIdentitySessionToolHandlers([w.rest], { durableSessionId: CHILD });
    const scriptRest = sessions.openIdentityOwnerTokenTool(w.rest, WF_SESSION, { workflow: { runId: "run-1", nodeExecutionId: "ne-1", step: 3 } });
    // [label, tool, call context, expected row fields]; `settled` is Boolean(row.endedAt).
    const steps = [
        ["chat", chatRest, {}, { owner: OWNER, rootSessionId: ROOT, sessionId: ROOT, tool: "example_rest", resource: FIXTURE_RESOURCE_KEY, outcome: "ok", runId: null, step: null, settled: true }],
        ["chat, second resource", chatQuery, { toolName: "example_query" }, { sessionId: ROOT, tool: "example_query", resource: OTHER_KEY, baseUrl: QUERY_URL, outcome: "ok" }],
        ["agent-step child", childRest, {}, { sessionId: CHILD, rootSessionId: ROOT, outcome: "ok" }],
        ["script step", scriptRest, {}, { sessionId: WF_SESSION, runId: "run-1", nodeExecutionId: "ne-1", step: 3, outcome: "ok" }],
    ];
    for (const [label, tool, context, want] of steps) {
        const sentBefore = w.sent.length, rowsBefore = w.auditStore.calls.length;
        assert.deepEqual(await tool.handler({}, { sessionId: "sdk-internal", ...context }), { status: 200 }, label);
        assert.equal(w.sent.length, sentBefore + 1, `${label}: one request sent`);
        assert.equal(w.auditStore.calls.length, rowsBefore + 1, `${label}: one row added`);
        const row = { ...w.auditStore.calls.at(-1), settled: Boolean(w.auditStore.calls.at(-1).endedAt) };
        assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, row[k]])), want, label);
        noSecrets(w.auditStore.calls);
    }
    assert.deepEqual(w.auditStore.calls.map((r) => [r.sessionId, r.tool, r.outcome]), [
        [ROOT, "example_rest", "ok"], [ROOT, "example_query", "ok"], [CHILD, "example_rest", "ok"], [WF_SESSION, "example_rest", "ok"],
    ]);
});

test("AUD-05 on: a refused call writes one refusal row and sends nothing", async () => {
    const w = await wire({ setting: "on" });
    const sessions = await loadSessions();
    const [guarded] = sessions.guardIdentitySessionToolHandlers([w.rest], { durableSessionId: ROOT });
    // A credential header the tool may not set: refused before anything is sent.
    const result = await guarded.handler({ url: `https://${FIXTURE_RESOURCE_HOST}/fabrikam/me?sig=q-canary-4410`, headers: { cookie: "fabrikam-cookie" } },
        { sessionId: "sdk-internal" });
    assert.match(JSON.stringify(result), /IDENTITY_/);
    assert.equal(w.sent.length, 0, "nothing sent");
    assert.equal(w.auditStore.calls.length, 1);
    const [row] = w.auditStore.calls;
    assert.equal(row.outcome, "IDENTITY_TOOL_NOT_SUPPORTED");
    assert.notEqual(row.outcome, "attempt");
    assert.equal(row.sessionId, ROOT);
    // The row names the refused call by its base URL only (no query, no body).
    assert.equal(row.baseUrl, `https://${FIXTURE_RESOURCE_HOST}/fabrikam/me`);
    const { baseUrl: _base, ...rest } = row;
    assert.ok(!JSON.stringify(rest).includes("fabrikam"), "no other argument in the row");
    noSecrets(w.auditStore.calls);
});

test("AUD-07 off and unset: no row for chat, agent-step and script calls, and the calls still run", async () => {
    for (const setting of ["off", undefined, " OFF "]) {
        const w = await wire({ setting });
        assert.ok(w.delegation, String(setting));
        assert.equal(w.delegation.audit ?? null, null, "no writer");
        const results = await callEverySource(w);
        for (const r of Object.values(results)) assert.deepEqual(r, { status: 200 });
        assert.equal(w.sent.length, 4);
        assert.deepEqual(w.auditStore.calls, [], `no rows with ${setting}`);
    }
});

test("AUD-08 a malformed value fails startup with a clear error naming the setting", async () => {
    const audit = await loadAudit();
    const tool = await loadTool();
    const worker = await loadWorker();
    for (const bad of ["yes", "1", "", "true", "on,off"]) {
        const expect = (err) => err?.code === "IDENTITY_TOOL_AUDIT_INVALID" && err.message.includes(SETTING);
        assert.throws(() => audit.identityToolAuditFromEnv({ [SETTING]: bad }), expect, JSON.stringify(bad));
        assert.throws(() => worker.resolveIdentityToolAudit(undefined, {
            PILOTSWARM_IDENTITY_SESSIONS: "1",
            [SETTING]: bad,
        }), expect, JSON.stringify(bad));
        assert.equal(withIdentityRegistry(false, () => worker.resolveIdentityToolAudit(undefined, { [SETTING]: bad })), "off",
            "ordinary deployments do not parse identity-only audit settings");
        // Read first, even with identity sessions off: a malformed value never starts quietly.
        assert.throws(() => tool.createIdentityUserDelegation({ catalog: null, env: { [SETTING]: bad } }), expect, JSON.stringify(bad));
    }
    assert.equal(worker.resolveIdentityToolAudit(undefined, {}), "off");
    assert.equal(worker.resolveIdentityToolAudit("on", {}), "on");
});

test("AUD-09 on with no audit table: no delegation (the calls refuse rather than run unaudited)", async () => {
    const logs = [];
    const tool = await loadTool();
    const catalog = { identityTokenStore: () => tokenStore(), recordEvents: async () => {}, getSessionIdentity: async () => null };
    assert.equal(tool.createIdentityUserDelegation({ catalog, env: { ...baseEnv(), [SETTING]: "on" }, log: (m) => logs.push(m) }), null);
    assert.ok(logs.some((l) => l.includes("IDENTITY_AUDIT_UNAVAILABLE")));
});
