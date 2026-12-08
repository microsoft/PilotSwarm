/**
 * AUDIT-1 — one audit row for every tool call made as the user, written by the worker's single delegation.
 *
 * With PILOTSWARM_IDENTITY_TOOL_AUDIT=on the trusted delegate writes one identity_tool_calls row per call, keyed
 * by the session whose tool ran: a chat ado_rest call, a chat Kusto call, an agent-step child's call, a Workflow
 * script step's call (with its run and step) and a refused call. Off (or unset) writes no row for any source. A
 * malformed value fails the worker's startup with a clear error. No row holds a token, argument or result.
 * Synthetic values only.
 *
 * Run: node --test test/unit/identity-tool-audit.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import { createFixtureKeyProvider, fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

const loadAudit = () => import("../../dist/identity-tool-audit.js");
const loadTool = () => import("../../dist/identity-ado-tools.js");
const loadSessions = () => import("../../dist/identity-sessions.js");
const loadWorker = () => import("../../dist/worker.js");

const CANARY = "eyJ0eXAiOiJKV1QifQ.eyJzY3AiOiJ2c28uY29kZSB2c28ud29yayJ9.CANARY-audit-canary-sig";
const SECRET_QUERY = "StormEvents | where Secret == 'q-canary-4410' | take 1";
const OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
const ROOT = "root-1";
const CHILD = "child-1";
const WF_SESSION = "wf-session-1";
const SETTING = "PILOTSWARM_IDENTITY_TOOL_AUDIT";
const KUSTO_URL = "https://sqladhoc.kusto.windows.net/v2/rest/query";
const KUSTO_BODY = JSON.stringify({ db: "Samples", csl: SECRET_QUERY, properties: { Options: { servertimeout: "00:01:00" } } });
const FRAMES = [{ FrameType: "DataSetHeader" }, { FrameType: "DataTable", TableKind: "PrimaryResult", Columns: [{ ColumnName: "n", ColumnType: "long" }], Rows: [[1]] }];

const baseEnv = () => ({
    ...fixtureKeyProviderEnv(),
    PILOTSWARM_IDENTITY_SESSIONS: "1",
    PILOTSWARM_IDENTITY_ADO_ORGANIZATION: "contoso",
    PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({
        kusto: { displayName: "Azure Data Explorer", resource: "https://kusto.kusto.windows.net", audiences: ["https://kusto.kusto.windows.net"] },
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
    };
}

/** A token store that already holds the owner's sealed ADO and Kusto tokens for the tree. */
async function warmTokenStore() {
    const store = tokenStore();
    for (const resource of ["ado", "kusto"]) {
        const envelope = await sealIdentityToken(createFixtureKeyProvider(), {
            purpose: "cache", rootSessionId: ROOT, resource, ownerProvider: OWNER.provider, ownerSubject: OWNER.subject,
        }, CANARY);
        store.tokens.set(store.k(ROOT, resource, OWNER), { envelope, expiresAt: Date.now() + 3_600_000 });
    }
    return store;
}

/** The services: ADO answers 200, Kusto answers frames. Every request is recorded. */
function serviceFetch(sent) {
    return async (input, init) => {
        const url = String(typeof input === "string" ? input : input?.url ?? input);
        sent.push(url);
        const body = url.startsWith("https://dev.azure.com/") ? { authenticatedUser: { id: "ado-alice" } } : FRAMES;
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
}

const ctx = () => globalThis[Symbol.for("pilotswarm.identityToolContext")].getStore();
const adoTool = () => ({
    name: "ado_rest", identityDelegation: "ado-fetch-v1",
    handler: async (args) => {
        try { const res = await ctx().adoFetch(args?.url ?? "https://dev.azure.com/contoso/_apis/connectionData"); return { status: res.status }; }
        catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
    },
});
const kustoTool = () => ({
    name: "kusto_query_native", identityDelegation: "kusto-fetch-v1",
    handler: async () => {
        try { const res = await ctx().kustoFetch(KUSTO_URL, { method: "POST", body: KUSTO_BODY, headers: { "content-type": "application/json" } }); return { status: res.status }; }
        catch (e) { return { resultType: "failure", textResultForLlm: e.message }; }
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
        getSessionIdentity: async (sessionId) => ({ mode: "user", rootSessionId: ROOT, provider: OWNER.provider, subject: OWNER.subject, sessionId }),
        ...(withAuditStore ? { identityToolCallStore: () => auditStore } : {}),
    };
    const env = baseEnv();
    if (setting !== undefined) env[SETTING] = setting;
    const sent = [];
    const delegation = tool.createIdentityAdoDelegation({ catalog, env, fetch: serviceFetch(sent), log: () => {} });
    const tools = [adoTool(), kustoTool()];
    if (delegation) tool.attachIdentityToolDelegates(tools, delegation);
    return { delegation, auditStore, sent, ado: tools[0], kusto: tools[1] };
}

/** One call from each source: chat ado_rest, chat Kusto, agent-step child ado_rest, script step ado_rest. */
async function callEverySource(w) {
    const sessions = await loadSessions();
    const [chatAdo, chatKusto] = sessions.guardIdentitySessionToolHandlers([w.ado, w.kusto], { durableSessionId: ROOT });
    const [childAdo] = sessions.guardIdentitySessionToolHandlers([w.ado], { durableSessionId: CHILD });
    const scriptAdo = sessions.openIdentityOwnerTokenTool(w.ado, WF_SESSION, { workflow: { runId: "run-1", nodeExecutionId: "ne-1", step: 3 } });
    return {
        chatAdo: await chatAdo.handler({}, { sessionId: "sdk-internal" }),
        chatKusto: await chatKusto.handler({}, { sessionId: "sdk-internal", toolName: "kusto_query_native" }),
        childAdo: await childAdo.handler({}, { sessionId: "sdk-internal" }),
        scriptAdo: await scriptAdo.handler({}, { sessionId: "sdk-internal" }),
    };
}

const noSecrets = (rows) => {
    const text = JSON.stringify(rows);
    for (const s of [CANARY, "q-canary-4410", "Bearer", "authenticatedUser"]) assert.ok(!text.includes(s), `no ${s} in a row`);
};

test("AUD-01 on: a chat ado_rest call writes one settled row keyed by the chat session", async () => {
    const w = await wire({ setting: "on" });
    assert.ok(w.delegation?.audit, "the delegation carries the one writer");
    const sessions = await loadSessions();
    const [guarded] = sessions.guardIdentitySessionToolHandlers([w.ado], { durableSessionId: ROOT });
    assert.deepEqual(await guarded.handler({}, { sessionId: "sdk-internal" }), { status: 200 });
    assert.equal(w.auditStore.calls.length, 1);
    const [row] = w.auditStore.calls;
    assert.deepEqual({ owner: row.owner, rootSessionId: row.rootSessionId, sessionId: row.sessionId, tool: row.tool, resource: row.resource, outcome: row.outcome, runId: row.runId, step: row.step },
        { owner: OWNER, rootSessionId: ROOT, sessionId: ROOT, tool: "ado_rest", resource: "ado", outcome: "ok", runId: null, step: null });
    assert.ok(row.endedAt, "settled");
    noSecrets(w.auditStore.calls);
});

test("AUD-02 on: a chat Kusto call writes one settled row", async () => {
    const w = await wire({ setting: "on" });
    const sessions = await loadSessions();
    const [guarded] = sessions.guardIdentitySessionToolHandlers([w.kusto], { durableSessionId: ROOT });
    assert.deepEqual(await guarded.handler({}, { sessionId: "sdk-internal", toolName: "kusto_query_native" }), { status: 200 });
    assert.equal(w.sent.length, 1);
    assert.equal(w.auditStore.calls.length, 1);
    const [row] = w.auditStore.calls;
    assert.equal(row.sessionId, ROOT);
    assert.equal(row.tool, "kusto_query_native");
    assert.equal(row.resource, "kusto");
    assert.equal(row.outcome, "ok");
    noSecrets(w.auditStore.calls);
});

test("AUD-03 on: an agent-step child's call writes one row with session_id = the child", async () => {
    const w = await wire({ setting: "on" });
    const sessions = await loadSessions();
    const [guarded] = sessions.guardIdentitySessionToolHandlers([w.ado], { durableSessionId: CHILD });
    await guarded.handler({}, { sessionId: "sdk-internal" });
    assert.equal(w.auditStore.calls.length, 1);
    assert.equal(w.auditStore.calls[0].sessionId, CHILD);
    assert.equal(w.auditStore.calls[0].rootSessionId, ROOT);
    assert.equal(w.auditStore.calls[0].outcome, "ok");
});

test("AUD-04 on: a script step's call writes one row with its run, node execution and step", async () => {
    const w = await wire({ setting: "on" });
    const sessions = await loadSessions();
    const tool = sessions.openIdentityOwnerTokenTool(w.ado, WF_SESSION, { workflow: { runId: "run-1", nodeExecutionId: "ne-1", step: 3 } });
    await tool.handler({}, { sessionId: "sdk-internal" });
    assert.equal(w.auditStore.calls.length, 1);
    const [row] = w.auditStore.calls;
    assert.deepEqual({ sessionId: row.sessionId, runId: row.runId, nodeExecutionId: row.nodeExecutionId, step: row.step, outcome: row.outcome },
        { sessionId: WF_SESSION, runId: "run-1", nodeExecutionId: "ne-1", step: 3, outcome: "ok" });
});

test("AUD-05 on: a refused call writes one refusal row and sends nothing", async () => {
    const w = await wire({ setting: "on" });
    const sessions = await loadSessions();
    const [guarded] = sessions.guardIdentitySessionToolHandlers([w.ado], { durableSessionId: ROOT });
    const result = await guarded.handler({ url: "https://dev.azure.com/fabrikam/_apis/connectionData" }, { sessionId: "sdk-internal" });
    assert.match(JSON.stringify(result), /IDENTITY_/);
    assert.equal(w.sent.length, 0, "nothing sent");
    assert.equal(w.auditStore.calls.length, 1);
    const [row] = w.auditStore.calls;
    assert.match(row.outcome, /^IDENTITY_[A-Z_]+$/);
    assert.notEqual(row.outcome, "attempt");
    assert.equal(row.sessionId, ROOT);
    // UX-2: the row names the refused call by its base URL only (no query, no body).
    assert.equal(row.baseUrl, "https://dev.azure.com/fabrikam/_apis/connectionData");
    const { baseUrl: _base, ...rest } = row;
    assert.ok(!JSON.stringify(rest).includes("fabrikam"), "no other argument in the row");
});

test("AUD-06 on: every source writes exactly one row (four calls, four rows)", async () => {
    const w = await wire({ setting: "on" });
    await callEverySource(w);
    assert.deepEqual(w.auditStore.calls.map((r) => [r.sessionId, r.tool, r.outcome]), [
        [ROOT, "ado_rest", "ok"], [ROOT, "kusto_query_native", "ok"], [CHILD, "ado_rest", "ok"], [WF_SESSION, "ado_rest", "ok"],
    ]);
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
        assert.throws(() => worker.resolveIdentityToolAudit(undefined, { [SETTING]: bad }), expect, JSON.stringify(bad));
        // Read first, even with identity sessions off: a malformed value never starts quietly.
        assert.throws(() => tool.createIdentityAdoDelegation({ catalog: null, env: { [SETTING]: bad } }), expect, JSON.stringify(bad));
    }
    assert.equal(worker.resolveIdentityToolAudit(undefined, {}), "off");
    assert.equal(worker.resolveIdentityToolAudit("on", {}), "on");
});

test("AUD-09 on with no audit table: no delegation (the calls refuse rather than run unaudited)", async () => {
    const logs = [];
    const tool = await loadTool();
    const catalog = { identityTokenStore: () => tokenStore(), recordEvents: async () => {}, getSessionIdentity: async () => null };
    assert.equal(tool.createIdentityAdoDelegation({ catalog, env: { ...baseEnv(), [SETTING]: "on" }, log: (m) => logs.push(m) }), null);
    assert.ok(logs.some((l) => l.includes("IDENTITY_AUDIT_UNAVAILABLE")));
});
