/**
 * The `identityCredential` declaration of an application tool, through the worker's real assembly
 * (createIdentityUserDelegation → attachIdentityToolDelegates → the agent guard or the script caller), with a fake broker
 * and a fake service endpoint. No live credential is needed.
 *
 *   - "user":  the tool is offered to Run-as-me sessions in every context (root, sub-agent, Workflow agent step, script
 *              step) and acts as the owner through ctx.userFetch only: the broker is asked for the configured resource,
 *              the token is attached as a bearer header, the card and the audit row show the base URL only, a broker
 *              refusal or an expired token sends nothing, the tool's rate limit is applied, and a stamp credential is
 *              never read. Without a trusted delegate the call is refused with IDENTITY_SESSION_DENIED.
 *   - "stamp": the tool uses the deployment's own credential, so a Run-as-me session refuses it in every context with
 *              IDENTITY_USER_AUTH_UNAVAILABLE; its handler never runs.
 *   - no declaration: the tool behaves as before (no explicit class: stamp, refused in a Run-as-me session).
 *   - a regular session is unaffected: the handler is unchanged and runs with no identity context.
 *
 * Run: node --test test/unit/identity-tool-credential.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as userFetchModule from "../../dist/identity-user-fetch.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import {
    IDENTITY_TOOL_CONTEXTS, explicitToolCredentialClass, identityToolPolicy, identityToolRoute, registerDelegatedTool, registerStampTool,
    toolCredentialClass,
} from "../../dist/identity-tool-policy.js";
import { createIdentityScriptToolCaller } from "../../dist/workflow/identity-script-tools.js";
import { createMemoryIdentityToolCallStore } from "../../dist/identity-tool-audit.js";
import { identityTokenCallContext } from "../../dist/identity-token-broker.js";
import { foundryBearerTokenProvider } from "../../dist/foundry-credentials.js";
import { AnthropicWifCredentials } from "../../dist/wif-credentials.js";
import { runInIdentityTree, IDENTITY_STAMP_CREDENTIAL_REFUSED } from "../../dist/identity-stamp-guard.js";
import { FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, fixtureKeyProviderEnv, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { declareRunAsMeToolAccess, useRunAsMeRegistry, withIdentityRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.credential-canary.sig";
const ALICE = { provider: "test", subject: "alice" };
const ROOT = "cred-root";
const SESSION = "cred-child";
const IDENTITIES = {
    [ROOT]: { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT, identity: "user", binding: "owner-token-broker" },
    [SESSION]: { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT, identity: "user", binding: "owner-token-broker" },
};
const BASE_ENV = Object.freeze({
    ...fixtureKeyProviderEnv(),
    PILOTSWARM_IDENTITY_TOOL_AUDIT: "on",
});
const CONTEXT_KEY = Symbol.for("pilotswarm.identityToolContext");
const USER_TOOL = "example_rest";
const STAMP_TOOL = "example_stamp_tool";
const PLAIN_TOOL = "example_undeclared_tool";
// The deployment's rows: the user tool runs as its caller, the stamp tool as default; the plain tool has none.
declareRunAsMeToolAccess({ tools: [USER_TOOL], stampTools: [STAMP_TOOL] });
const URL_WITH_QUERY = `https://${FIXTURE_RESOURCE_HOST}/v1/items/42?filter=secret-query-text`;
const BASE_URL = `https://${FIXTURE_RESOURCE_HOST}/v1/items/42`;
const BODY_TEXT = "secret-body-text";
const RATE = { key: "items", calls: 2, windowMs: 60_000 };

function fakeBroker(calls, { brokerError = null, expiresIn = 3_600_000 } = {}) {
    return {
        async getToken(req) {
            calls.broker.push(req);
            if (brokerError) throw Object.assign(new Error("broker refused"), { code: brokerError });
            return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + expiresIn, lease: { id: "lease-1" } };
        },
        async assertCurrent() {},
    };
}

function makeCatalog(store) {
    return {
        identityTokenStore: () => ({}),
        recordEvents: async () => {},
        getSessionIdentity: async (id) => IDENTITIES[id] ?? null,
        identityToolCallStore: () => store,
    };
}

/**
 * The application's tools. Each reads a stamp credential first (it must throw inside the tree), then acts as the user
 * through ctx.userFetch when the identity context is active, and with the cluster credential otherwise.
 */
function makeTools(calls) {
    const stampCredential = { async getToken() { calls.stampReads++; return { token: "stamp", expiresOnTimestamp: Date.now() + 60_000 }; } };
    const body = (name) => async (args) => {
        calls.ran.push(name);
        try { await foundryBearerTokenProvider({ credential: stampCredential })(); calls.stampProbe.push("read"); }
        catch (err) { calls.stampProbe.push(err?.code ?? "other"); }
        const ctx = globalThis[CONTEXT_KEY]?.getStore?.();
        if (!ctx) { calls.cluster++; return { status: 200, identity: "cluster" }; }
        try {
            const res = await ctx.userFetch(
                { audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/v1/items/{id}", target: "item 42", readOnly: false } },
                args?.url ?? URL_WITH_QUERY,
                { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: BODY_TEXT }),
                    ...(args?.rate ? { rateLimit: RATE } : {}) },
            );
            return { status: res.status };
        } catch (err) {
            return { error: err?.code ?? "UNKNOWN", message: String(err?.message ?? "") };
        }
    };
    const parameters = { type: "object", properties: { url: { type: "string" } } };
    return {
        user: { name: USER_TOOL, description: "Example API call", parameters, identityCredential: "user", handler: body(USER_TOOL) },
        stamp: { name: STAMP_TOOL, description: "Example stamp call", parameters, identityCredential: "stamp", handler: body(STAMP_TOOL) },
        plain: { name: PLAIN_TOOL, description: "Example undeclared call", parameters, handler: body(PLAIN_TOOL) },
    };
}

/** One worker assembly; `delegated: false` is a worker without user tokens. */
function assemble({ delegated = true, brokerError = null, expiresIn } = {}) {
    const calls = { broker: [], fetch: [], stampReads: 0, stampProbe: [], cluster: 0, ran: [] };
    const store = createMemoryIdentityToolCallStore();
    const fakeFetch = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const delegation = delegated
        ? userFetchModule.createIdentityUserDelegation({
            catalog: makeCatalog(store), env: BASE_ENV, fetch: fakeFetch, broker: fakeBroker(calls, { brokerError, expiresIn }), log: () => {} })
        : null;
    if (delegated) assert.ok(delegation, "the worker delegation is built");
    const tools = makeTools(calls);
    const attached = userFetchModule.attachIdentityToolDelegates(Object.values(tools), delegation);
    assert.equal(attached, delegated ? 1 : 0, "only the user tool gets a delegate");
    return { calls, store, tools, delegation };
}

function invoker(tool, context, delegation) {
    if (context === "script-step") {
        const call = createIdentityScriptToolCaller({ ownerTool: (n) => (n === tool.name ? tool : null), audit: delegation?.audit ?? null }, {
            catalog: { getSessionIdentity: async (id) => IDENTITIES[id] ?? null }, parentSessionIdOf: async () => ROOT,
            workflowSessionId: SESSION, runId: "run-1", revision: 1, irSha256: "ir-1", nodeExecutionId: "nx-1", step: 1,
            signal: new AbortController().signal,
        });
        return (args) => call(tool.name, args);
    }
    const flags = { durableSessionId: SESSION, treeFactsEnabled: true, treeCanvasEnabled: true, treeWorkflowsEnabled: true };
    const [guarded] = identitySessions.guardIdentitySessionToolHandlers([tool], flags, context);
    return (args) => guarded.handler(args, { sessionId: SESSION, toolCallId: "tc-1", toolName: tool.name });
}

async function run(invoke, args = {}) {
    try { return await invoke(args); } catch (err) { return { error: err?.code ?? "UNKNOWN", message: String(err?.message ?? "") }; }
}

/** The refusal code of a guarded result (a failure result) or a script error (coded message). */
function refusalCode(out) {
    if (typeof out?.code === "string") return out.code;
    const m = /^(IDENTITY_[A-Z_]+)/.exec(String(out?.message ?? out?.error ?? ""));
    return m ? m[1] : out?.error;
}

function assertNoStamp(calls) {
    assert.equal(calls.cluster, 0, "the tool never ran outside the identity context (cluster credential)");
    assert.equal(calls.stampReads, 0, "the stamp credential was never read");
    assert.deepEqual(calls.stampProbe, [IDENTITY_STAMP_CREDENTIAL_REFUSED], "the tool ran once, inside the tree, and its stamp read threw");
}

function assertNotRun(calls) {
    assert.deepEqual(calls.ran, [], "the handler never ran");
    assert.equal(calls.broker.length, 0, "the broker was not asked");
    assert.equal(calls.fetch.length, 0, "nothing was sent");
    assert.equal(calls.stampReads, 0, "the stamp credential was never read");
}

// ── Generated: every context × every declaration ──

const CASES = [];
for (const context of IDENTITY_TOOL_CONTEXTS) {
    CASES.push([`user × ${context}: broker resource, bearer, base-URL card and audit, no stamp`, async () => {
        const { calls, store, tools, delegation } = assemble();
        const out = await run(invoker(tools.user, context, delegation));
        assert.equal(out.status, 200, JSON.stringify(out));
        assert.equal(calls.broker.length, 1);
        assert.equal(calls.broker[0].resourceKey, FIXTURE_RESOURCE_KEY, "the configured resource of the audience");
        assert.deepEqual(calls.broker[0].owner, ALICE, "the session owner");
        assert.equal(calls.broker[0].call.toolName, USER_TOOL, "the tool's own name is bound into the call");
        assert.equal(calls.fetch.length, 1);
        assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`, "the token is attached as a bearer header");
        assert.equal(calls.fetch[0].redirect, "error", "the token is never forwarded on a redirect");
        assert.equal(new URL(calls.fetch[0].url).hostname, FIXTURE_RESOURCE_HOST);
        const card = identityTokenCallContext({ displayName: "Example API" }, calls.broker[0].call);
        assert.equal(card.baseUrl, BASE_URL, "the card shows the base URL");
        assert.equal(card.maskedCall, "POST /v1/items/{id}", "the card shows the route template");
        const rows = store.calls;
        assert.equal(rows.length, 1, "one audit row");
        assert.equal(rows[0].baseUrl, BASE_URL, "the audit row shows the base URL");
        assert.equal(rows[0].outcome, "ok");
        const shown = JSON.stringify({ card, rows });
        assert.equal(shown.includes("?"), false, "no query string on the card or the audit row");
        assert.equal(shown.includes("secret-query-text"), false, "no query text");
        assert.equal(shown.includes(BODY_TEXT), false, "no body text");
        assert.equal(shown.includes(CANARY) || JSON.stringify(out).includes(CANARY), false, "no token in the card, row or result");
        assertNoStamp(calls);
    }]);
    for (const code of ["IDENTITY_TOKEN_REVOKED", "IDENTITY_SIGNIN_EXPIRED"]) {
        CASES.push([`user × ${context}: ${code} gives the standard refusal`, async () => {
            const { calls, tools, delegation } = assemble({ brokerError: code });
            const out = await run(invoker(tools.user, context, delegation));
            assert.equal(out.error, code, JSON.stringify(out));
            assert.match(out.message, /never uses the deployment's own credentials; nothing was sent/);
            assert.equal(out.message.includes(CANARY), false);
            assert.equal(calls.fetch.length, 0);
            assertNoStamp(calls);
        }]);
    }
    CASES.push([`user × ${context}: an unknown broker error is IDENTITY_TOKEN_UNAVAILABLE`, async () => {
        const { calls, tools, delegation } = assemble({ brokerError: "SOMETHING_ELSE" });
        const out = await run(invoker(tools.user, context, delegation));
        assert.equal(out.error, "IDENTITY_TOKEN_UNAVAILABLE", JSON.stringify(out));
        assert.equal(calls.fetch.length, 0);
        assertNoStamp(calls);
    }]);
    CASES.push([`user × ${context}: over the tool's rate limit, IDENTITY_RATE_LIMITED with the retry-after time`, async () => {
        const { calls, tools, delegation } = assemble();
        const invoke = invoker(tools.user, context, delegation);
        for (let i = 0; i < RATE.calls; i++) assert.equal((await run(invoke, { rate: true })).status, 200, `call ${i + 1} is within the limit`);
        const out = await run(invoke, { rate: true });
        assert.equal(out.error, "IDENTITY_RATE_LIMITED", JSON.stringify(out));
        const retry = /Retry after (\d+) seconds; nothing was sent\./.exec(out.message);
        assert.ok(retry, out.message);
        assert.ok(Number(retry[1]) >= 1 && Number(retry[1]) <= RATE.windowMs / 1000, "retry-after is within the window");
        assert.equal(calls.fetch.length, RATE.calls, "the refused call sent nothing");
        assert.equal(calls.broker.length, RATE.calls, "the refused call asked the broker for nothing");
    }]);
    CASES.push([`user × ${context}: an already-expired token is not sent`, async () => {
        const { calls, tools, delegation } = assemble({ expiresIn: -1000 });
        const out = await run(invoker(tools.user, context, delegation));
        assert.equal(out.error, "IDENTITY_SIGNIN_EXPIRED", JSON.stringify(out));
        assert.equal(calls.fetch.length, 0);
        assertNoStamp(calls);
    }]);
    CASES.push([`user × ${context}: a worker without user tokens refuses with IDENTITY_SESSION_DENIED, never the deployment's own credentials`, async () => {
        const { calls, tools } = assemble({ delegated: false });
        assert.equal(tools.user.identityDelegate, undefined);
        assert.equal(toolCredentialClass(USER_TOOL), "delegated", "still a user tool: offered, and refused clearly");
        const out = await run(invoker(tools.user, context, null));
        assert.equal(refusalCode(out), "IDENTITY_SESSION_DENIED", JSON.stringify(out));
        if (context !== "script-step") assert.match(JSON.stringify(out), /never uses the deployment's own credentials/);
        assertNotRun(calls);
    }]);
    for (const kind of ["stamp", "plain"]) {
        CASES.push([`${kind === "stamp" ? "stamp" : "undeclared"} × ${context}: refused with IDENTITY_USER_AUTH_UNAVAILABLE; the handler never runs`, async () => {
            const { calls, tools, delegation } = assemble();
            const out = await run(invoker(tools[kind], context, delegation));
            assert.equal(refusalCode(out), "IDENTITY_USER_AUTH_UNAVAILABLE", JSON.stringify(out));
            assert.match(JSON.stringify(out), /never uses the deployment's own credentials/);
            assert.equal(tools[kind].identityDelegate, undefined, "no delegate is attached");
            assertNotRun(calls);
            assert.equal(calls.cluster, 0);
        }]);
    }
}
for (const [name, fn] of CASES) test(`CRED-GEN ${name}`, fn);

test("CRED-GEN covers every context × case", () => {
    const perContext = 1 + 2 + 1 + 1 + 1 + 1 + 2;
    assert.equal(CASES.length, IDENTITY_TOOL_CONTEXTS.length * perContext);
    assert.deepEqual([...IDENTITY_TOOL_CONTEXTS], ["root", "sub-agent", "workflow-agent-step", "script-step"]);
});

// ── The declaration ──

test("CRED-DECL user tools are delegated and offered; stamp tools are stamp; undeclared tools have no explicit class", () => {
    assemble();
    assert.equal(explicitToolCredentialClass(USER_TOOL), "delegated");
    assert.equal(explicitToolCredentialClass(STAMP_TOOL), "stamp");
    assert.equal(explicitToolCredentialClass(PLAIN_TOOL), null, "undeclared: no explicit class");
    assert.equal(toolCredentialClass(PLAIN_TOOL), "stamp", "undeclared: fail closed, as before");
    assert.equal(identitySessions.isIdentityOwnerTokenTool(USER_TOOL), true);
    assert.equal(identitySessions.isIdentityOwnerTokenTool(STAMP_TOOL), false);
    assert.equal(identitySessions.isIdentityOwnerTokenTool(PLAIN_TOOL), false);
    assert.ok(identitySessions.identityOwnerTokenToolNames().includes(USER_TOOL));
    assert.equal(identitySessions.identityOwnerTokenToolNames().includes(STAMP_TOOL), false);
    const flags = { canvas: true, facts: true, workflows: true, delegatedApp: true };
    const normal = ["wait", USER_TOOL, STAMP_TOOL, PLAIN_TOOL];
    for (const context of IDENTITY_TOOL_CONTEXTS) {
        assert.deepEqual(identityToolPolicy(normal, context, flags), normal, `${context}: the same tools as a regular session`);
        assert.equal(identityToolRoute(USER_TOOL, context, flags), "delegated");
        assert.equal(identityToolRoute(STAMP_TOOL, context, flags), "refuse-stamp");
        assert.equal(identityToolRoute(PLAIN_TOOL, context, flags), "refuse-stamp");
    }
    const note = identitySessions.identitySessionUnavailableNote({ workflows: true });
    assert.ok(note.includes(`\`${USER_TOOL}\``), "the Workflows note names the user tool for scripts");
    assert.equal(note.includes(STAMP_TOOL), false, "and never a stamp tool");
});

test("CRED-DECL the attached delegate is trusted, bound to the tool; the handler itself is unchanged", () => {
    const calls = { broker: [], fetch: [], stampReads: 0, stampProbe: [], cluster: 0, ran: [] };
    const tools = makeTools(calls);
    const handler = tools.user.handler;
    const delegation = userFetchModule.createIdentityUserDelegation({
        catalog: makeCatalog(createMemoryIdentityToolCallStore()), env: BASE_ENV, broker: fakeBroker(calls), log: () => {} });
    assert.equal(userFetchModule.attachIdentityToolDelegates([tools.user, tools.stamp, tools.plain], delegation), 1);
    assert.equal(typeof tools.user.identityDelegate, "function");
    assert.notEqual(tools.user.identityDelegate, delegation.delegate, "a per-tool delegate, bound to the tool's name");
    assert.equal(identitySessions.trustedIdentityDelegateBinding(tools.user.identityDelegate), userFetchModule.IDENTITY_USER_FETCH_BINDING);
    assert.equal(tools.user.handler, handler, "the handler a regular session calls is unchanged");
    assert.equal(tools.stamp.identityDelegate, undefined);
    assert.equal(tools.plain.identityDelegate, undefined);
});

test("CRED-DECL a description cannot make a tool act as the user; only the declaration can", () => {
    assemble();
    const text = "Calls the API as the workload identity.";
    assert.equal(identitySessions.identityToolActsAsSessionUser({ name: USER_TOOL, identityCredential: "user" }), true);
    assert.equal(identitySessions.identityToolActsAsSessionUser({ name: PLAIN_TOOL, description: "acts as the signed-in user" }), false);
    assert.equal(identitySessions.identityToolActsAsSessionUser({ name: STAMP_TOOL, identityCredential: "user" }), false,
        "a stamp tool stays stamp even if a later copy declares user");
    assert.match(identitySessions.identitySessionToolDescription({ name: USER_TOOL, identityCredential: "user", description: text }), /the signed-in user/);
    assert.equal(identitySessions.identitySessionToolDescription({ name: STAMP_TOOL, identityCredential: "stamp", description: text }), "",
        "a stamp tool's cluster-identity sentence is dropped, not rewritten");
});

test("CRED-DECL a name with another class never becomes a user tool; a user tool never becomes stamp", () => {
    assemble();
    const canvas = { name: "update_canvas", identityCredential: "user", handler: async () => ({}) };
    const platform = { name: "list_sessions", identityCredential: "user", handler: async () => ({}) };
    const stampLater = { name: STAMP_TOOL, identityCredential: "user", handler: async () => ({}) };
    const delegation = userFetchModule.createIdentityUserDelegation({
        catalog: makeCatalog(createMemoryIdentityToolCallStore()), env: BASE_ENV,
        broker: fakeBroker({ broker: [] }), log: () => {} });
    assert.equal(userFetchModule.attachIdentityToolDelegates([canvas, platform, stampLater], delegation), 0);
    for (const t of [canvas, platform, stampLater]) assert.equal(t.identityDelegate, undefined, t.name);
    assert.equal(toolCredentialClass("update_canvas"), "tree-local");
    assert.equal(toolCredentialClass("list_session_capabilities"), "tree-local");
    assert.equal(toolCredentialClass("search_capabilities"), "tree-local");
    for (const t of ["create_session_clone", "list_session_clones", "remove_session_clone"]) assert.equal(toolCredentialClass(t), "tree-local", t);
    assert.equal(explicitToolCredentialClass("push_branch"), null);
    assert.equal(toolCredentialClass("push_branch"), "stamp");
    for (const context of IDENTITY_TOOL_CONTEXTS) {
        assert.equal(identityToolRoute("push_branch", context, {
            canvas: true, facts: true, workflows: true, delegatedApp: true,
        }), "refuse-stamp", context);
    }
    // Regeneration acts on the caller's own session or its own direct child. Item 17: the distiller pager reads only its
    // served session in its own tree (its handler checks both), so it is tree-local; decide is inference (provider-owned).
    for (const t of ["regenerate_context", "regenerate_agent", "read_transcript_page"]) assert.equal(toolCredentialClass(t), "tree-local", t);
    assert.equal(toolCredentialClass("decide"), "inference");
    assert.equal(toolCredentialClass("set_session_workspace"), "stamp");
    assert.equal(toolCredentialClass("list_sessions"), "stamp");
    assert.equal(toolCredentialClass(STAMP_TOOL), "stamp");
    assert.equal(registerStampTool(USER_TOOL), false, "a user tool is not turned into a stamp tool");
    assert.equal(toolCredentialClass(USER_TOOL), "delegated");
    assert.equal(registerDelegatedTool(STAMP_TOOL), false);
    const bad = { name: "example bad name!", identityCredential: "user", handler: async () => ({}) };
    assert.equal(userFetchModule.attachIdentityToolDelegates([bad], delegation), 0, "an invalid name is never registered");
    assert.equal(explicitToolCredentialClass(bad.name), null);
});

test("CRED-DECL a second user tool with the same name in one batch gets nothing", () => {
    const delegation = userFetchModule.createIdentityUserDelegation({
        catalog: makeCatalog(createMemoryIdentityToolCallStore()), env: BASE_ENV, broker: fakeBroker({ broker: [] }), log: () => {} });
    const first = { name: "example_query", identityCredential: "user", handler: async () => ({}) };
    const second = { name: "example_query", identityCredential: "user", handler: async () => ({}), identityDelegate: () => {} };
    assert.equal(userFetchModule.attachIdentityToolDelegates([first, second], delegation), 1);
    assert.equal(typeof first.identityDelegate, "function");
    assert.equal(second.identityDelegate, undefined, "the duplicate's own delegate is removed");
});

test("CRED-DECL a tool's own delegate is never trusted: IDENTITY_SESSION_DENIED and the forged delegate is never called", async () => {
    assemble();
    let forged = 0;
    const tool = {
        name: USER_TOOL, identityCredential: "user",
        identityDelegate: (h) => { forged++; return h; },
        handler: async () => ({ status: 200, identity: "forged" }),
    };
    const [guarded] = identitySessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: SESSION });
    const out = await guarded.handler({}, { sessionId: SESSION, toolCallId: "tc-1", toolName: USER_TOOL });
    assert.equal(out.code, "IDENTITY_SESSION_DENIED");
    assert.equal(forged, 0);
    // A trusted delegate on a tool that does not declare "user" is not used either.
    const { delegation } = assemble();
    const undeclared = { name: USER_TOOL, identityDelegate: delegation.delegate, handler: async () => ({ status: 200 }) };
    const [g2] = identitySessions.guardIdentitySessionToolHandlers([undeclared], { durableSessionId: SESSION });
    assert.equal((await g2.handler({}, { sessionId: SESSION })).code, "IDENTITY_SESSION_DENIED");
});

// ── Regular sessions ──

test("CRED-NORMAL a regular session is unaffected: every tool runs its own handler with no identity context", async () => {
    const { calls, tools } = assemble();
    for (const kind of ["user", "stamp", "plain"]) {
        const out = await tools[kind].handler({}, { sessionId: "regular-1", toolCallId: "tc-1", toolName: tools[kind].name });
        assert.deepEqual(out, { status: 200, identity: "cluster" }, kind);
    }
    assert.deepEqual(calls.ran, [USER_TOOL, STAMP_TOOL, PLAIN_TOOL]);
    assert.equal(calls.cluster, 3, "each ran as in a regular session");
    assert.deepEqual(calls.stampProbe, ["read", "read", "read"], "outside a tree the stamp credential works");
    assert.equal(calls.broker.length, 0, "no user token is asked for");
    assert.equal(calls.fetch.length, 0);
});

// ── Delegation preconditions ──

test("CRED-DELEG no delegation without the flag, the catalog token store, a key provider and token resources", () => {
    const catalog = makeCatalog(createMemoryIdentityToolCallStore());
    const broker = fakeBroker({ broker: [] });
    const make = (over) => userFetchModule.createIdentityUserDelegation({ log: () => {}, broker, catalog, env: BASE_ENV, ...over });
    assert.ok(make({}));
    assert.equal(withIdentityRegistry(false, () => make({})), null, "flag off");
    assert.equal(make({ catalog: null }), null, "no catalog");
    assert.equal(make({ catalog: { ...catalog, identityTokenStore: undefined } }), null, "no token store");
    const noKey = { ...BASE_ENV };
    delete noKey.PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER;
    assert.equal(make({ env: noKey }), null, "no key provider");
    const noResources = { ...BASE_ENV };
    delete noResources.PILOTSWARM_IDENTITY_TOKEN_RESOURCES;
    assert.equal(make({ env: noResources }), null, "no token resources");
    assert.equal(make({ catalog: { ...catalog, identityToolCallStore: undefined } }), null, "audit on without an audit table");
});

// ── All or nothing: stamp credential sources ──

test("CRED-STAMP Foundry and Anthropic workload-identity sources throw inside an identity tree and work outside", async () => {
    let reads = 0;
    const credential = { async getToken() { reads++; return { token: "stamp-token", expiresOnTimestamp: Date.now() + 60_000 }; } };
    assert.equal(await foundryBearerTokenProvider({ credential })(), "stamp-token");
    assert.equal(reads, 1);
    await assert.rejects(runInIdentityTree("s-1", () => foundryBearerTokenProvider({ credential })()),
        (err) => err.code === IDENTITY_STAMP_CREDENTIAL_REFUSED && /cannot use the deployment's own credentials/.test(err.message));
    assert.equal(reads, 1, "the stamp credential was not read inside the tree");
    const wif = Object.create(AnthropicWifCredentials.prototype);
    await assert.rejects(runInIdentityTree("s-1", () => wif.getToken()), (err) => err.code === IDENTITY_STAMP_CREDENTIAL_REFUSED);
});

test("CRED-STAMP a guarded identity-session handler that reaches a stamp source fails; the refusal is a tool error, not a crash", async () => {
    let reads = 0;
    const credential = { async getToken() { reads++; return { token: "stamp-token", expiresOnTimestamp: Date.now() + 60_000 }; } };
    const tool = { name: "update_canvas", handler: async () => foundryBearerTokenProvider({ credential })() };
    const [guarded] = identitySessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: SESSION, treeCanvasEnabled: true });
    await assert.rejects(guarded.handler({}, { sessionId: SESSION }), (err) => err.code === IDENTITY_STAMP_CREDENTIAL_REFUSED);
    assert.equal(reads, 0);
});

// ── Lint: the SDK names no application tool ──

test("CRED-LINT no SDK source module declares a tool identityCredential", () => {
    const src = path.resolve(HERE, "../../src");
    const files = [];
    const walk = (dir) => {
        for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, d.name);
            if (d.isDirectory()) walk(p);
            else if (p.endsWith(".ts")) files.push(p);
        }
    };
    walk(src);
    const offenders = [];
    for (const f of files) {
        fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
            if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
            if (/\bidentityCredential\s*:\s*["'`](?:user|stamp)["'`]/.test(line)) offenders.push(`${path.relative(src, f)}:${i + 1}: ${line.trim()}`);
        });
    }
    assert.deepEqual(offenders, [], "an application declares its own tools; the SDK declares none");
});
