/**
 * A Workflow script step in a Run-as-me tree calls a user-credential tool
 * (one that declares `identityCredential: "user"`) as the owner.
 *
 * - One entry point: agent steps (guardIdentitySessionToolHandlers) and script steps (identity-script-tools.ts) both open
 *   the owner-token tool through openIdentityOwnerTokenTool; nothing else reads a tool's trusted delegate.
 * - Identity: the Workflow and its parent are Run-as-me sessions of one identity and one root, checked on every call;
 *   a cross-tree, other-user or as-cluster (managed) side fails closed (IDENTITY_TREE_MISMATCH) before anything runs.
 * - Consent: the one Allow prompt, exactly as for agent steps. A script call asks the token broker like an agent tool does:
 *   a stored-token hit is used, a miss asks the owner (identity.token_approval_requested) per session tree and service. There is
 *   no stored per-step or per-tool grant and no grant-only mode.
 * - No declaration: a script calls any brokered tool without listing it in the definition; the Allow prompt is the gate.
   Every other tool is refused with the policy's coded text.
 * - Audit (setting on): the delegate's one writer records an attempt row (with resource, run and step) before
 *   dispatch; if it fails nothing is sent. Refusals after the route check are recorded too. The script sees fixed coded text, never tool or broker text.
 * - Canary: the fake token never reaches the sandbox env, the script's output or errors, the audit or events.
 *
 * The "runtime" tests run a real script in the credential-scrubbed sandbox (needs unshare and user namespaces).
 *
 * Run: node --test test/unit/identity-workflow-script-tools.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { realSandboxSkip } from "../support/real-sandbox.mjs";
import { registerWorkflow, ROOT_SCOPE, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import * as userFetchModule from "../../dist/identity-user-fetch.js";
import { createIdentityScriptToolCaller } from "../../dist/workflow/identity-script-tools.js";
import { declareToolIdentity } from "../../dist/identity-registry.js";
import { SessionManager } from "../../dist/session-manager.js";
import { createMemoryIdentityToolCallStore } from "../../dist/identity-tool-audit.js";
import { FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, fixtureKeyProviderEnv, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { setup as brokerSetup, BROKER_OWNER, BROKER_TREE } from "../support/identity-token-broker-fixture.mjs";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../dist/user-session-settings.js";
import { declareRunAsMeToolAccess, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.wfst-user-canary.sig";
const USER_TOOL = "example_rest";
const ALICE_ID = "example-alice";
const ME_PATH = "v1/profile/me";
const ALICE = { provider: "test", subject: "alice" };
const ROOT = "st-root";
const WF = "st-wf";
const USER = (root = ROOT, who = ALICE) => ({ mode: "user", provider: who.provider, subject: who.subject, rootSessionId: root, identity: "user", binding: "owner-token-broker" });
const MANAGED = { mode: "default", provider: null, subject: null, rootSessionId: "managed-root", identity: "default", binding: "ambient" };
const IR = "ir-sha-1";

useRunAsMeRegistry();
// The deployment row of the brokered tool: visible to default and user, run as the caller.
const declareUserTool = () => declareRunAsMeToolAccess({ tools: [USER_TOOL] });
declareUserTool();
// The refusal cases below run with canvas KV, canvas apps and facts set off; the unconfigured defaults are on.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_CANVAS_KV: "false", PILOTSWARM_USER_SESSION_CANVAS_APPS: "false", PILOTSWARM_USER_SESSION_FACTS: "off" }));

const ENV = Object.freeze({ ...fixtureKeyProviderEnv(), [FLAG]: "1" });

/**
 * The application's user-credential tool: it declares `identityCredential: "user"` and acts as the owner through the
 * identity context's userFetch when one is active, and with the cluster credential otherwise. Each call records the
 * context it saw (public behaviour only: the context's mode and whether userFetch was there).
 */
function stubUserTool(calls) {
    return {
        name: USER_TOOL,
        description: "Call the Example API.",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        identityCredential: "user",
        handler: async (args) => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            calls.seen?.push(ctx ? { mode: ctx.mode, userFetch: typeof ctx.userFetch } : null);
            const url = `https://${FIXTURE_RESOURCE_HOST}/${args.path}`;
            if (!ctx) { calls.mi.push(url); return { url, status: 200, body: { authenticatedUser: { id: "cluster-mi" } } }; }
            const res = await ctx.userFetch({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/v1/{path}", target: "profile", readOnly: true } },
                url, { method: "GET", headers: { Accept: "application/json" } });
            return { url, status: res.status, ok: res.ok, body: await res.json() };
        },
    };
}

/** The worker's real delegation (createIdentityUserDelegation) over the given broker, attached to a fresh tool. */
function delegatedTool({ broker, identities, fetchImpl, store = null, calls = { mi: [] } }) {
    const catalog = { identityTokenStore: () => ({}), recordEvents: async () => {}, getSessionIdentity: async (id) => identities[id] ?? null,
        ...(store ? { identityToolCallStore: () => store } : {}) };
    const delegation = userFetchModule.createIdentityUserDelegation({ catalog, env: ENV, toolAudit: store ? "on" : "off", broker,
        ...(fetchImpl ? { fetch: fetchImpl } : {}), log: () => {} });
    assert.ok(delegation, "the worker delegation is built");
    const userTool = stubUserTool(calls);
    assert.equal(userFetchModule.attachIdentityToolDelegates([userTool], delegation), 1);
    return { userTool, audit: delegation.audit ?? null };
}

/** A trusted owner delegate over a fake broker that hands out the canary. */
function ownerSetup(identities, hooks = {}, store = null) {
    const calls = { mi: [], broker: [], fetch: [], seen: [] };
    const broker = {
        async getToken(req) {
            calls.broker.push({ ...req });
            await hooks.onGetToken?.();
            return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } };
        },
        async assertCurrent() { await hooks.assertCurrent?.(); },
    };
    const fetchImpl = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        if (hooks.fetch) return hooks.fetch(url, init);
        return new Response(JSON.stringify({ authenticatedUser: { id: ALICE_ID } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const { userTool, audit } = delegatedTool({ broker, identities, fetchImpl, store, calls });
    return { calls, userTool, audit };
}

const catalogOf = (identities) => ({ getSessionIdentity: async (id) => identities[id] ?? null });

function callerFixture({ identities = { [WF]: USER(), [ROOT]: USER() }, parent = ROOT, store,
    ownerTool, ownerHooks, signal = new AbortController().signal, canvas } = {}) {
    const st = store ?? createMemoryIdentityToolCallStore();
    const { calls, userTool, audit } = ownerSetup(identities, ownerHooks, st);
    const call = createIdentityScriptToolCaller({ ownerTool: ownerTool ?? ((n) => (n === USER_TOOL ? userTool : null)), audit, ...(canvas ? { canvas } : {}) }, {
        catalog: catalogOf(identities), parentSessionIdOf: async () => parent, workflowSessionId: WF, runId: "run-1", revision: 1,
        irSha256: IR, nodeExecutionId: "nx-1", step: 1, signal,
    });
    return { call, calls, store: st, identities };
}

async function codeOf(promise) {
    try { await promise; return null; } catch (error) { return { code: error.code, message: error.message }; }
}

// ── One entry point ──

test("SCRIPT-TOOL-ENTRY agent and script callers both run the tool through the trusted delegate, both interactive (the same Allow prompt)", async () => {
    // Script caller.
    const { call, calls } = callerFixture();
    const out = await call(USER_TOOL, { path: ME_PATH });
    assert.equal(out.status, 200);
    // Agent caller: the guard of an identity session's tools.
    const agent = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    const [guarded] = identitySessions.guardIdentitySessionToolHandlers([agent.userTool], { durableSessionId: WF });
    const agentOut = await guarded.handler({ path: ME_PATH }, { sessionId: WF, toolCallId: "agent-1", toolName: USER_TOOL });
    assert.equal(agentOut.status, 200, JSON.stringify(agentOut));
    assert.equal(JSON.stringify(agentOut).includes(CANARY), false, "canary: the agent step's result carries no token");
    assert.equal(JSON.stringify(out).includes(CANARY), false, "canary: the script step's result carries no token");
    // Observed through the tool and the broker: both ran inside the owner's context and asked the same token request.
    for (const [who, c] of [["script", calls], ["agent", agent.calls]]) {
        assert.deepEqual(c.seen, [{ mode: "user", userFetch: "function" }], `${who}: the tool ran in the identity context`);
        assert.equal(c.broker.length, 1, `${who}: one token request`);
        assert.deepEqual([c.broker[0].call.toolName, c.broker[0].sessionId, c.broker[0].resourceKey], [USER_TOOL, WF, FIXTURE_RESOURCE_KEY], who);
        assert.equal("interactive" in c.broker[0], false, `${who}: the token request may ask the owner`);
        assert.equal(c.mi.length, 0, `${who}: never the cluster identity`);
    }
});

test("SCRIPT-TOOL-ENTRY static: only openIdentityOwnerTokenTool reads a tool's trusted delegate", () => {
    const src = path.resolve(HERE, "../../src");
    const readers = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (p.endsWith(".ts")) {
                fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => {
                    if (/identityDelegate\b/.test(line) && !/^\s*(\*|\/\/)/.test(line)
                        && !/delete t\.identityDelegate|t\.identityDelegate = bound/.test(line)) readers.push(`${path.relative(src, p)}:${i + 1}`);
                });
            }
        }
    };
    walk(src);
    assert.equal(readers.length, 1, readers.join(", "));
    const text = fs.readFileSync(path.join(src, "identity-sessions.ts"), "utf8");
    const start = text.indexOf("export function openIdentityOwnerTokenTool");
    const end = text.indexOf("\n}\n", start);
    assert.ok(text.slice(start, end).includes("(tool as any)?.identityDelegate"), "the one reader is the entry point");
    const scriptTools = fs.readFileSync(path.join(src, "workflow/identity-script-tools.ts"), "utf8");
    assert.match(scriptTools, /openIdentityOwnerTokenTool\(tool, ctx\.workflowSessionId, \{ sendGate: gate, workflow \}\)/);
    assert.doesNotMatch(scriptTools, /createIdentityTokenBroker|getToken\(|userFetch|identityToolContextStorage|trustedDelegateFor/, "no second token path");
    // The identity tool context (which carries userFetch) is entered only by the delegation factory.
    const runners = [];
    const walk2 = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walk2(p);
            else if (p.endsWith(".ts")) {
                const t = fs.readFileSync(p, "utf8");
                if (/identityToolContextStorage\(\)/.test(t)) runners.push(path.relative(src, p));
            }
        }
    };
    walk2(src);
    assert.deepEqual(runners, ["identity-user-fetch.ts"]);
    const userFetchSrc = fs.readFileSync(path.join(src, "identity-user-fetch.ts"), "utf8");
    const factory = userFetchSrc.indexOf("export function createIdentityUserDelegation");
    assert.ok(factory > 0);
    for (const m of userFetchSrc.matchAll(/storage\.run\(/g)) assert.ok(m.index > factory, "storage.run only inside createIdentityUserDelegation");
});

test("SCRIPT-TOOL-ENTRY an untrusted delegate is refused (IDENTITY_SESSION_DENIED) and the handler never runs", async () => {
    const ran = [];
    const tool = { name: USER_TOOL, identityCredential: "user", handler: async () => { ran.push(1); return "ran"; } };
    tool.identityDelegate = (handler) => handler;
    const { call, store } = callerFixture({ ownerTool: () => tool });
    const err = await codeOf(call(USER_TOOL, { path: "x" }));
    assert.equal(err?.code, "IDENTITY_SESSION_DENIED");
    assert.equal(err.message, `IDENTITY_SESSION_DENIED: tool ${USER_TOOL} failed`, "fixed coded text only");
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_SESSION_DENIED"]);
    assert.deepEqual(ran, []);
});

// ── Identity ──

test("SCRIPT-TOOL-ID same tree: the call runs as the owner with the token on the host, and is audited", async () => {
    const { call, calls, store } = callerFixture();
    const out = await call(USER_TOOL, { path: ME_PATH });
    assert.equal(out.body.authenticatedUser.id, ALICE_ID);
    assert.equal(calls.fetch.length, 1);
    assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`, "the host sent the owner's token");
    assert.equal(JSON.stringify(out).includes(CANARY), false, "the result carries no token");
    assert.deepEqual(store.calls.map(c => [c.owner.subject, c.rootSessionId, c.sessionId, c.runId, c.nodeExecutionId, c.step, c.tool,
        c.resource, c.outcome]), [["alice", ROOT, WF, "run-1", "nx-1", 1, USER_TOOL, FIXTURE_RESOURCE_KEY, "ok"]]);
    assert.equal("origin" in store.calls[0], false, "no grant reference in the audit");
    assert.equal(JSON.stringify(store.calls).includes(CANARY), false);
    // The base URL is the one argument the audit keeps; no query and no body.
    assert.equal(store.calls[0].baseUrl, `https://${FIXTURE_RESOURCE_HOST}/${ME_PATH}`);
    const withoutBase = store.calls.map(({ baseUrl: _b, ...c }) => c);
    assert.equal(JSON.stringify(withoutBase).includes("profile"), false, "no other argument in the audit");
});

test("SCRIPT-TOOL-ID cross-tree, other user, managed parent or managed Workflow (mixed mode) fail closed before any send", async () => {
    const cases = {
        "cross-tree parent": { [WF]: USER(), [ROOT]: USER("other-root") },
        "other user's parent": { [WF]: USER(), [ROOT]: USER(ROOT, { provider: "test", subject: "mallory" }) },
        "as-cluster parent": { [WF]: USER(), [ROOT]: MANAGED },
        "as-cluster Workflow": { [WF]: MANAGED, [ROOT]: USER() },
        "unknown parent": { [WF]: USER() },
    };
    for (const [label, identities] of Object.entries(cases)) {
        const { call, calls, store } = callerFixture({ identities });
        const err = await codeOf(call(USER_TOOL, { path: "x" }));
        assert.equal(err?.code, "IDENTITY_TREE_MISMATCH", label);
        assert.equal(calls.broker.length + calls.fetch.length + calls.mi.length, 0, `${label}: nothing sent`);
        assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_TREE_MISMATCH"], `${label}: refusal audited, nothing dispatched`);
    }
});

test("SCRIPT-TOOL-ID an identity change between calls of one script run fails closed", async () => {
    const identities = { [WF]: USER(), [ROOT]: USER() };
    const { call, calls } = callerFixture({ identities });
    await call(USER_TOOL, { path: "a" });
    identities[WF] = { ...USER(), incarnation: "reused" };
    identities[ROOT] = { ...USER(), incarnation: "reused" };
    const err = await codeOf(call(USER_TOOL, { path: "b" }));
    assert.equal(err?.code, "IDENTITY_TREE_MISMATCH");
    assert.equal(calls.fetch.length, 1);
});

test("SCRIPT-TOOL-ID forged session, run or step ids in the arguments are ignored", async () => {
    const { call, calls, store } = callerFixture();
    await call(USER_TOOL, { path: ME_PATH, sessionId: "victim", workflowSessionId: "victim", runId: "r-x", step: 99,
        durableSessionId: "victim" });
    assert.equal(calls.broker[0].sessionId, WF);
    assert.equal(calls.broker[0].rootSessionId, ROOT);
    assert.deepEqual([store.calls[0].sessionId, store.calls[0].runId, store.calls[0].step], [WF, "run-1", 1]);
});

/** A script caller over the real token broker (memory store, fixture key vault): the Allow prompt is the broker's. */
async function brokerCaller({ onSleep, approvalTimeoutMs } = {}) {
    const b = await brokerSetup({ onSleep, ...(approvalTimeoutMs ? { options: { approvalTimeoutMs } } : {}) });
    const who = { provider: BROKER_OWNER.provider, subject: BROKER_OWNER.subject };
    const identities = { [WF]: USER(BROKER_TREE, who), [BROKER_TREE]: USER(BROKER_TREE, who) };
    const fetched = [];
    const store = createMemoryIdentityToolCallStore();
    const { userTool, audit } = delegatedTool({ broker: b.broker, identities, store, fetchImpl: async (url, init) => {
        fetched.push(new Headers(init?.headers).get("authorization"));
        return new Response(JSON.stringify({ authenticatedUser: { id: ALICE_ID } }), { status: 200, headers: { "content-type": "application/json" } });
    } });
    const call = createIdentityScriptToolCaller({ ownerTool: (n) => (n === USER_TOOL ? userTool : null), audit }, {
        catalog: catalogOf(identities), parentSessionIdOf: async () => BROKER_TREE, workflowSessionId: WF, runId: "run-1", revision: 1,
        irSha256: IR, nodeExecutionId: "nx-1", step: 1, signal: new AbortController().signal,
    });
    return { b, call, fetched, store };
}

test("SCRIPT-TOOL-CONSENT an undeclared brokered tool: a stored-token miss raises the normal Allow prompt; after the owner allows it the delegated token is sent", async () => {
    const BEARER = "eyJ0eXAiOiJKV1QiLCJhbGciOiJub25lIn0.eyJzY3AiOiJ2c28uY29kZSJ9.CANARY-wfst-allow";
    let handed = false;
    const { b, call, fetched, store } = await brokerCaller({ onSleep: async (c, clock) => {
        if (handed || c.store.requests.size === 0) return;
        handed = true;
        // The fetch checks expiry against the real clock; the broker against its fake one.
        await c.handOff(BEARER, Math.max(clock, Date.now()) + 60 * 60_000);
    } });
    const out = await call(USER_TOOL, { path: ME_PATH });
    assert.equal(out.status, 200);
    assert.deepEqual(b.allEvents.filter(e => e.sessionId === WF).map(e => e.eventType), ["identity.token_approval_requested"],
        "the script's call asks the owner in its own session, as an agent call does");
    assert.equal(JSON.stringify(b.allEvents).includes("CANARY-wfst-allow"), false, "no token in the prompt");
    assert.deepEqual(fetched, [`Bearer ${BEARER}`]);
    assert.deepEqual(store.calls.map(c => c.outcome), ["ok"]);
    // The approval is per tree and service: the next call reuses it without asking again.
    await call(USER_TOOL, { path: ME_PATH });
    assert.equal(b.allEvents.filter(e => e.sessionId === WF).length, 1);
    assert.equal(fetched.length, 2);
});

test("SCRIPT-TOOL-CONSENT the owner's deny ends the call with IDENTITY_TOKEN_APPROVAL_DENIED; nothing is sent", async () => {
    let answered = false;
    const { call, fetched, store } = await brokerCaller({ onSleep: async (c) => {
        if (answered || c.store.requests.size === 0) return;
        answered = true;
        const request = [...c.store.requests.values()].at(-1);
        c.store.putHandoff(request.requestId, { status: "denied", expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration });
    } });
    assert.equal((await codeOf(call(USER_TOOL, { path: "x" })))?.code, "IDENTITY_TOKEN_APPROVAL_DENIED");
    assert.deepEqual(fetched, []);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_TOKEN_APPROVAL_DENIED"]);
});

test("SCRIPT-TOOL-CONSENT static: no per-step or per-tool grant remains in the SDK, API, portal or host", () => {
    const roots = ["../../src", "../../api/src", "../../../app/web", "../../../app/host/src", "../../../app/ui"].map(r => path.resolve(HERE, r));
    const hits = [];
    const walk = (dir) => { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!["node_modules", "dist", "test", "build"].includes(e.name)) walk(p); continue; }
        if (!/\.(ts|js|mjs|jsx|tsx)$/.test(p)) continue;
        const text = fs.readFileSync(p, "utf8");
        if (/setIdentityScriptGrant|grantWorkflowScriptTool|setIdentityScriptToolGrant|workflow_identity_tool_grants|IDENTITY_GRANT_REQUIRED/.test(text)) hits.push(p);
        if (/(src|web|host)\//.test(p) && !/entra\.js$|controller\.js$/.test(p) && /interactive:\s*false/.test(text)) hits.push(`${p} (interactive:false)`);
    } };
    for (const r of roots) walk(r);
    assert.deepEqual(hits, []);
});

test("SCRIPT-TOOL-ALLOW a declared brokered tool runs; a non-brokered tool is refused with coded text and nothing is sent", async () => {
    const { call, calls, store } = callerFixture();
    const out = await call(USER_TOOL, { path: ME_PATH });
    assert.equal(out.status, 200);
    assert.deepEqual(store.calls.map(c => c.outcome), ["ok"]);
    for (const [tool, code] of [["store_fact", "IDENTITY_FACTS_DISABLED"], ["zz_unclassified_tool", "IDENTITY_USER_AUTH_UNAVAILABLE"]]) {
        const other = callerFixture();
        const refused = await codeOf(other.call(tool, {}));
        assert.equal(refused?.code, code, tool);
        assert.match(refused.message, new RegExp(`^${code}: `), tool);
        assert.equal(other.calls.broker.length + other.calls.fetch.length, 0, `${tool}: nothing sent`);
    }
    assert.equal(calls.broker.length > 0, true);
});

test("SCRIPT-TOOL-VISIBLE the tool's current row decides the Workflow's identity before any consent, token read or send", async () => {
    try {
        for (const [label, row, code] of [
            ["no row", null, "TOOL_UNDECLARED"],
            ["a row that does not list user", { visibleTo: ["default"], runAs: "inherit" }, "TOOL_CALLER_DENIED"],
        ]) {
            useRunAsMeRegistry();
            if (row) declareToolIdentity(`tool:${USER_TOOL}`, row);
            const { call, calls, store } = callerFixture();
            const refused = await codeOf(call(USER_TOOL, { path: ME_PATH }));
            assert.equal(refused?.code, code, label);
            assert.match(refused.message, new RegExp(`^${code}: `), label);
            assert.equal(calls.broker.length + calls.fetch.length + calls.mi.length, 0, `${label}: no token read, nothing sent`);
            assert.deepEqual(calls.seen, [], `${label}: the handler never ran`);
            assert.deepEqual(store.calls.map((c) => c.outcome), [code], `${label}: audited as refused, no call`);
        }
    } finally {
        useRunAsMeRegistry();
        declareUserTool();
    }
});

test("SCRIPT-TOOL-ALLOW the definition spec has no scriptTools key", () => {
    const base = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: poller, version: "1.0.0" }
initial: poll
states:
  poll: { type: script, runtime: node, source: "await setResult('done', {});", timeoutSeconds: 30, transition: { next: { done: finish } } }
  finish: { type: terminal, outcome: succeeded }
`;
    assert.equal(compileWorkflow(base).valid, true);
    const out = compileWorkflow(`${base}scriptTools: [${USER_TOOL}]\n`);
    assert.equal(out.valid, false);
    assert.ok(out.diagnostics.some(d => d.code === "WORKFLOW_FIELD_UNKNOWN" && d.path === "$.scriptTools"), JSON.stringify(out.diagnostics));
});

// ── Audit ──

test("SCRIPT-TOOL-AUDIT an audit write that fails sends nothing (IDENTITY_AUDIT_UNAVAILABLE)", async () => {
    const store = createMemoryIdentityToolCallStore();
    store.recordAttempt = async () => { throw new Error("db down"); };
    const { call, calls } = callerFixture({ store });
    assert.equal((await codeOf(call(USER_TOOL, { path: "x" })))?.code, "IDENTITY_AUDIT_UNAVAILABLE");
    assert.equal(calls.broker.length + calls.fetch.length, 0);
});

test("SCRIPT-TOOL-AUDIT a failing tool reaches the script as fixed coded text; its text (even a token) does not", async () => {
    const leaky = { name: USER_TOOL, identityCredential: "user",
        handler: async () => ({ resultType: "failure", code: "EXAMPLE_HTTP_401", textResultForLlm: `denied for Bearer ${CANARY}` }) };
    const { userTool } = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    leaky.identityDelegate = userTool.identityDelegate;
    const { call, store } = callerFixture({ ownerTool: () => leaky });
    const err = await codeOf(call(USER_TOOL, { path: "x" }));
    assert.equal(err?.message, `EXAMPLE_HTTP_401: tool ${USER_TOOL} failed`);
    assert.deepEqual(store.calls, [], "the audit is the delegate's fetch: a tool that sent no request writes no row");
    const thrower = { name: USER_TOOL, identityCredential: "user", handler: async () => { throw new Error(`boom ${CANARY}`); } };
    thrower.identityDelegate = userTool.identityDelegate;
    const second = callerFixture({ ownerTool: () => thrower });
    const err2 = await codeOf(second.call(USER_TOOL, { path: "x" }));
    assert.equal(err2?.message, `IDENTITY_TOOL_FAILED: tool ${USER_TOOL} failed`);
    assert.equal(JSON.stringify([err, err2, store.calls, second.store.calls]).includes(CANARY), false);
});

// ── The send boundary (Security review of f05e053e5) ──

test("a tree revoke while the token is read is checked again at the send boundary: nothing is sent", async () => {
    const revoked = () => { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); };
    const { call, calls, store } = callerFixture({ ownerHooks: { assertCurrent: revoked } });
    assert.equal((await codeOf(call(USER_TOOL, { path: ME_PATH })))?.code, "IDENTITY_TOKEN_REVOKED");
    assert.equal(calls.broker.length, 1);
    assert.equal(calls.fetch.length, 0);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_TOKEN_REVOKED"]);
});

test("an interactive:false option is not a mode: the owner-token call is the ordinary interactive one", async () => {
    const { userTool, calls } = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    const opened = identitySessions.openIdentityOwnerTokenTool(userTool, WF, { interactive: false });
    const out = await opened.handler({ path: "x" }, { sessionId: WF, interactive: false });
    assert.equal(out.status, 200);
    assert.equal("interactive" in calls.broker[0], false);
    assert.equal(calls.fetch.length, 1);
});

test("a transport failure after dispatch is audited as unknown; a pre-send refusal is not", async () => {
    const { call, calls, store } = callerFixture({ ownerHooks: { fetch: async () => { throw new TypeError("socket hang up"); } } });
    assert.equal((await codeOf(call(USER_TOOL, { path: "x" })))?.code, "IDENTITY_OUTCOME_UNKNOWN");
    assert.equal(calls.fetch.length, 1);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_OUTCOME_UNKNOWN"]);
    const pre = callerFixture({ ownerHooks: { assertCurrent: () => { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); } } });
    await codeOf(pre.call(USER_TOOL, { path: "x" }));
    assert.equal(pre.calls.fetch.length, 0);
    assert.notEqual(pre.store.calls[0].outcome, "IDENTITY_OUTCOME_UNKNOWN");
});

test("a stopped script run cannot start an owner request, before or during the token read", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const before = callerFixture({ signal: stopped.signal });
    assert.equal((await codeOf(before.call(USER_TOOL, { path: "x" })))?.code, "IDENTITY_SCRIPT_STOPPED");
    assert.equal(before.calls.fetch.length + before.calls.broker.length, 0);
    const stop = new AbortController();
    const during = callerFixture({ signal: stop.signal, ownerHooks: { onGetToken: async () => { stop.abort(); } } });
    assert.equal((await codeOf(during.call(USER_TOOL, { path: "x" })))?.code, "IDENTITY_SCRIPT_STOPPED");
    assert.equal(during.calls.fetch.length, 0);
    assert.deepEqual(during.store.calls.map(c => c.outcome), ["IDENTITY_SCRIPT_STOPPED"]);
});

test("the stop signal holds from the gate to the end of the request: a stop before send sends nothing, a stop during send aborts it", async () => {
    const identities = { [WF]: USER(), [ROOT]: USER() };
    let scheduleStop = () => {};
    const broker = { async getToken() { return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "l" } }; },
        async assertCurrent() { scheduleStop(); } };
    const opts = { broker, resolveIdentity: async (id) => identities[id] ?? null, env: ENV, log: () => {} };
    // A stop scheduled k microtask turns after the dispatch check, for every k up to well past dispatch.
    for (let k = 0; k <= 12; k++) {
        const stop = new AbortController();
        const sent = [];
        const fetchImpl = (url, init) => {
            sent.push({ stoppedAtSend: stop.signal.aborted, signal: init.signal });
            return new Promise((resolve, reject) => {
                init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
                setTimeout(() => resolve(new Response("{}", { status: 200 })), 30);
            });
        };
        scheduleStop = () => {
            let p = Promise.resolve();
            for (let i = 0; i < k; i++) p = p.then(() => {});
            p.then(() => stop.abort());
        };
        const gate = { signal: stop.signal };
        const userFetch = userFetchModule.createIdentityUserFetch({ ...opts, fetch: fetchImpl })({ durableSessionId: WF, sendGate: gate });
        const result = await codeOf(userFetch({ audience: FIXTURE_RESOURCE }, `https://${FIXTURE_RESOURCE_HOST}/${ME_PATH}`, { method: "GET" }));
        assert.ok(stop.signal.aborted, `k=${k}: the stop fired`);
        for (const s of sent) assert.equal(s.stoppedAtSend, false, `k=${k}: a stopped run never reaches fetch`);
        if (sent.length === 0) assert.equal(result?.code, "IDENTITY_SCRIPT_STOPPED", `k=${k}`);
        else {
            assert.equal(sent[0].signal.aborted, true, `k=${k}: a stop during the request aborts its signal`);
            assert.ok(result, `k=${k}: the aborted request does not answer`);
        }
    }
});

test("a stop during an owner request aborts it and is audited as unknown", async () => {
    const stop = new AbortController();
    let fetchSignal;
    const inFlight = callerFixture({ signal: stop.signal, ownerHooks: { fetch: (url, init) => {
        fetchSignal = init.signal;
        setTimeout(() => stop.abort(), 5);
        return new Promise((resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            setTimeout(() => resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } })), 200);
        });
    } } });
    assert.equal((await codeOf(inFlight.call(USER_TOOL, { path: "x" })))?.code, "IDENTITY_OUTCOME_UNKNOWN");
    assert.equal(inFlight.calls.fetch.length, 1);
    assert.equal(fetchSignal.aborted, true, "the stop aborts the in-flight request");
    assert.deepEqual(inFlight.store.calls.map(c => c.outcome), ["IDENTITY_OUTCOME_UNKNOWN"]);
});

test("static: the runtime hands the run's stop signal to the script caller", () => {
    const src = fs.readFileSync(path.join(HERE, "../../src/workflow/runtime.ts"), "utf8");
    assert.ok(/createIdentityScriptToolCaller\([\s\S]{0,800}signal: tools\.stop\.signal/.test(src), "runtime.ts passes tools.stop.signal");
});

// ── Runtime: a real script in the scrubbed sandbox ──

const SCRIPT_BASE = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: poller, version: "1.0.0" }
initial: poll
states:
  poll: { type: script, runtime: node, source: "await setResult('done', {});", timeoutSeconds: 30, transition: { next: { done: finish } } }
  finish: { type: terminal, outcome: succeeded }
`;

/** These tests run a real sandboxed script; on a machine that cannot sandbox, the product refuses the run, so they skip. */
const REAL_SKIP = realSandboxSkip();

/** The runScript activity over a fake store (as identity-workflows-isolation.test.mjs), with the script-tool deps. */
function scriptActivity({ source, identities, store, testRun = false, canvas, catalog: catalogOverride }) {
    const compiled = compileWorkflow(SCRIPT_BASE);
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    const reached = [];
    const events = [];
    const ir = structuredClone(compiled.ir);
    ir.nodes.poll.source = source;
    const run = { runId: "run-1", workflowSessionId: WF, mode: testRun ? "test" : "live", status: "running", pausedFrom: null, revision: 1,
        inputs: {}, irSha256: compiled.irSha256, controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const known = {
        readNodeExecution: async id => ({ nodeExecutionId: id, runId: "run-1", nodeId: "poll", nodeType: "script", ordinal: 1, state: "pending",
            scopeId: ROOT_SCOPE, kvRevision: null, input: null }),
        readRun: async () => run,
        readRevisionIr: async () => ir,
        readDefinition: async () => ({ parentSessionId: ROOT }),
        readTestFixtures: async () => (testRun ? [] : []),
        enterScript: async (_id, begin) => { reached.push("enterScript"); begin(1); return { entered: true, attempt: 1 }; },
        isNodePending: async () => true,
        recordSessionEvents: async (_sid, evs) => { events.push(...evs); },
    };
    const proxy = new Proxy(known, { get: (target, name) => {
        if (name in target) return target[name];
        if (typeof name === "symbol" || name === "then") return undefined;
        return async () => { reached.push(`store.${String(name)}`); throw new Error(`store.${String(name)} was used`); };
    } });
    const { calls, userTool, audit } = ownerSetup(identities, {}, store ?? null);
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store: proxy, catalog: catalogOverride ?? { getSession: async () => null, getSessionEvents: async () => [], ...catalogOf(identities) }, enabled: () => true,
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); return null; },
        openToolExecutor: async () => { reached.push("openToolExecutor"); throw new Error("openToolExecutor reached"); },
        identityScriptTools: { ownerTool: (n) => (n === USER_TOOL ? userTool : null), audit, ...(canvas ? { canvas } : {}) },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
    });
    const handler = activities.get(WORKFLOW_ACTIVITIES.runScript);
    const actx = { getClient: () => null, isCancelled: () => false, traceInfo() {}, traceWarn() {}, traceError() {}, traceDebug() {} };
    return { runScript: () => handler(actx, { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "ctl-1" }), reached, calls, events };
}

function succeeded(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.resultKind, "business", `${what}: ${answer.result.valueText}`);
    return JSON.parse(answer.result.valueText);
}

const PROBE = `const out = { env: Object.entries(process.env).map(([k, v]) => k + "=" + v).join("\\n") };
try { out.user = await callTool("${USER_TOOL}", { path: "${ME_PATH}" }); } catch (e) { out.err = { code: e.code ?? null, message: e.message }; }
try { out.fd = require("fs").readdirSync("/proc/self/fd").join(","); } catch { out.fd = null; }
await setResult("done", out);`;

test("SCRIPT-TOOL-RUN same tree, no declaration and no grant row: the sandboxed script gets the result; the token stays on the host (canary)", { skip: REAL_SKIP }, async () => {
    const store = createMemoryIdentityToolCallStore();
    const forged = PROBE.replace(`{ path: "${ME_PATH}" }`, `{ path: "${ME_PATH}", runId: "forged", step: 99, workflowSessionId: "victim" }`);
    const { runScript, reached, calls, events } = scriptActivity({ source: forged, identities: { [WF]: USER(), [ROOT]: USER() }, store });
    const answer = await runScript();
    const text = JSON.stringify(answer);
    const out = succeeded(answer, "same tree");
    assert.equal(out.err, undefined, JSON.stringify(out.err));
    assert.equal(out.user.body.authenticatedUser.id, ALICE_ID);
    assert.equal(calls.fetch[0]?.authorization, `Bearer ${CANARY}`);
    assert.equal(text.includes(CANARY), false, "no token in the script's env, output or result");
    assert.equal(out.env.includes("CANARY"), false);
    assert.equal(JSON.stringify(events).includes(CANARY), false, "no token in events");
    assert.equal(JSON.stringify(store.calls).includes(CANARY), false, "no token in the audit");
    assert.deepEqual(store.calls.map(c => [c.outcome, c.runId, c.step, c.sessionId]), [["ok", "run-1", 1, WF]],
        "host-stamped run, step and session; the fd 4 request's forged ids are ignored");
    assert.equal(reached.includes("openToolExecutor") || reached.includes("resolveToolBinding"), false, "no as-cluster tool session");
    assert.equal(calls.mi.length, 0);
});

test("SCRIPT-TOOL-RUN refusals reach the script as coded errors; nothing is sent and no as-cluster executor opens", { skip: REAL_SKIP }, async () => {
    const cases = [
        { label: "cross-tree", identities: { [WF]: USER(), [ROOT]: USER("other") }, code: "IDENTITY_TREE_MISMATCH" },
        { label: "mixed mode", identities: { [WF]: USER(), [ROOT]: MANAGED }, code: "IDENTITY_TREE_MISMATCH" },
    ];
    for (const c of cases) {
        const store = createMemoryIdentityToolCallStore();
        const { runScript, reached, calls } = scriptActivity({ source: PROBE, identities: c.identities, store });
        const answer = await runScript();
        if (c.label === "mixed mode" && answer?.result?.resultKind === "runtime_error") {
            // A run whose Workflow is in a user tree but whose parent is as-cluster may also be refused before the script.
            assert.equal(calls.fetch.length, 0);
            continue;
        }
        const out = succeeded(answer, c.label);
        assert.equal(out.err?.code, c.code, `${c.label}: ${JSON.stringify(out.err)}`);
        assert.equal(calls.fetch.length + calls.mi.length, 0, `${c.label}: nothing sent`);
        assert.equal(reached.includes("openToolExecutor"), false, c.label);
        assert.equal(JSON.stringify(answer).includes(CANARY), false, c.label);
    }
});

test("SCRIPT-01 a script runs only on a trusted identity answer for its session, whatever this process's identity setting", async () => {
    const { classifyScriptIdentity } = await import("../../dist/workflow/script-sandbox.js");
    const noLookup = { getSession: async () => null, getSessionEvents: async () => [] };
    // A store without the identity columns still answers through its lookup (the real catalog then reports managed);
    // the schema flag alone proves nothing about a session.
    const schemaOnly = { ...noLookup, identitySchemaAvailable: () => false };
    const unreadable = Object.defineProperty({ ...noLookup }, "getSessionIdentity", { get() { throw new Error("skewed"); } });
    try {
        for (const runAsMe of [false, true]) {
            useRunAsMeRegistry(runAsMe);
            const label = runAsMe ? "registry {default, user}" : "registry {default}";
            for (const catalog of [null, {}, noLookup, schemaOnly, unreadable, { getSessionIdentity: async () => null },
                { ...schemaOnly, getSessionIdentity: async () => null }, { getSessionIdentity: async () => ({ mode: "service" }) }]) {
                const result = await classifyScriptIdentity(catalog, WF);
                assert.equal(result.kind, "refused", `${label}: ${JSON.stringify(Object.keys(catalog ?? {}))}`);
                assert.match(result.message, /IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE: IDENTITY_LOOKUP_FAILED/);
            }
            // Controls: a proven-managed session runs as always (also on a store without the identity columns); a
            // user-bound one runs isolated.
            assert.equal((await classifyScriptIdentity({ getSessionIdentity: async () => MANAGED }, WF)).kind, "default", label);
            assert.equal((await classifyScriptIdentity({ ...schemaOnly, getSessionIdentity: async () => MANAGED }, WF)).kind, "default", label);
            assert.equal((await classifyScriptIdentity({ getSessionIdentity: async () => USER() }, WF)).kind, "user", label);

            // The run: refused before its tool grant is read, its entry is stored or any process starts.
            if (!runAsMe) {
                // Without Run-as-me the worker builds no owner delegation at all.
                assert.equal(userFetchModule.createIdentityUserDelegation({ catalog: catalogOf({}), env: ENV, toolAudit: "off",
                    broker: { async getToken() { throw new Error("no token"); }, async assertCurrent() {} }, log: () => {} }), null, label);
            }
            for (const catalog of [noLookup, schemaOnly]) {
                // The fixture's owner delegate needs Run-as-me registered; the run reads the registry of this pass.
                useRunAsMeRegistry(true);
                declareUserTool();
                const { runScript, reached, calls } = scriptActivity({ source: "await setResult('done', {});", identities: {}, catalog });
                useRunAsMeRegistry(runAsMe);
                const answer = await runScript();
                assert.equal(answer?.result?.resultKind, "runtime_error", `${label}: ${JSON.stringify(answer)}`);
                assert.match(answer.result.valueText ?? JSON.stringify(answer), /IDENTITY_LOOKUP_FAILED/, label);
                assert.deepEqual(reached, [], `${label}: no tool binding, no entry, no process`);
                assert.equal(calls.fetch.length + calls.mi.length, 0, label);
            }
        }
    } finally {
        useRunAsMeRegistry();
        declareUserTool();
    }
});

// ── Display-only tree canvas from a Run-as-me script step ──

/** A host canvas hook that records each call and answers like SessionManager.runIdentityScriptCanvasTool. */
function canvasHook() {
    const seen = [];
    return { seen, canvas: async (name, args, opts) => { seen.push({ name, args, workflowSessionId: opts.workflowSessionId }); return { updated: true }; } };
}

test("SCRIPT-CANVAS a script's update_canvas on its parent runs host-side as the Workflow; no broker, no audit row", async () => {
    const hook = canvasHook();
    const { call, calls, store } = callerFixture({ canvas: hook.canvas });
    assert.deepEqual(await call("update_canvas", { session_id: "parent", patch: { n: 1 } }), { updated: true });
    assert.deepEqual(hook.seen, [{ name: "update_canvas", args: { session_id: "parent", patch: { n: 1 } }, workflowSessionId: WF }]);
    for (const name of ["draw_canvas", "read_canvas", "show_canvas"]) await call(name, { session_id: "parent" });
    assert.deepEqual(hook.seen.map(s => s.name), ["update_canvas", "draw_canvas", "read_canvas", "show_canvas"]);
    assert.equal(calls.broker.length + calls.fetch.length + calls.mi.length, 0, "a display-only canvas uses no credential");
    assert.equal(store.calls.length, 0, "no audit row: the call uses no credential");
});

test("SCRIPT-CANVAS a Workflow outside its parent's Run-as-me tree, or under a regular parent, never reaches the canvas", async () => {
    for (const identities of [{ [WF]: USER(), [ROOT]: USER("other-root") }, { [WF]: USER(), [ROOT]: USER(ROOT, { provider: "test", subject: "mallory" }) },
        { [WF]: USER(), [ROOT]: MANAGED }]) {
        const hook = canvasHook();
        const { call } = callerFixture({ identities, canvas: hook.canvas });
        assert.equal((await codeOf(call("update_canvas", { session_id: "parent", patch: {} })))?.code, "IDENTITY_TREE_MISMATCH");
        assert.equal(hook.seen.length, 0);
    }
});

test("SCRIPT-CANVAS canvas_kv and the canvas app tools stay refused; other tree-local tools stay refused in scripts", async () => {
    const hook = canvasHook();
    const { call } = callerFixture({ canvas: hook.canvas });
    for (const name of ["canvas_kv", "publish_canvas_app", "find_canvas_app"]) {
        assert.equal((await codeOf(call(name, {})))?.code, "IDENTITY_TOOL_NOT_SUPPORTED", name);
    }
    assert.equal((await codeOf(call("store_fact", {})))?.code, "IDENTITY_FACTS_DISABLED");
    assert.equal((await codeOf(call("zz_unclassified_tool", {})))?.code, "IDENTITY_USER_AUTH_UNAVAILABLE", "an unknown tool is stamp");
    assert.equal(hook.seen.length, 0);
    // Without the worker's canvas hook the canvas is refused like any other script tool, not run another way.
    const bare = callerFixture({});
    assert.equal((await codeOf(bare.call("update_canvas", { session_id: "parent", patch: {} })))?.code, "IDENTITY_TOOL_DENIED");
});

test("SCRIPT-CANVAS runtime: a sandboxed script's update_canvas reaches the host canvas hook; canvas_kv is a coded error", { skip: REAL_SKIP }, async () => {
    const hook = canvasHook();
    const source = `const out = {};
try { out.canvas = await callTool("update_canvas", { session_id: "parent", patch: { status: "ok" } }); } catch (e) { out.canvasErr = { code: e.code ?? null, message: e.message }; }
try { out.kv = await callTool("canvas_kv", { op: "get", key: "a" }); } catch (e) { out.kvErr = { code: e.code ?? null, message: e.message }; }
await setResult("done", out);`;
    const { runScript, reached } = scriptActivity({ source, identities: { [WF]: USER(), [ROOT]: USER() }, canvas: hook.canvas });
    const out = succeeded(await runScript(), "script canvas");
    assert.equal(out.canvasErr, undefined, JSON.stringify(out.canvasErr));
    assert.deepEqual(out.canvas, { updated: true });
    assert.deepEqual(hook.seen.map(s => [s.name, s.workflowSessionId]), [["update_canvas", WF]]);
    assert.match(String(out.kvErr?.message), /IDENTITY_TOOL_NOT_SUPPORTED/);
    assert.equal(reached.includes("openToolExecutor") || reached.includes("resolveToolBinding"), false, "no as-cluster tool session");
});

/** A SessionManager whose catalog keeps canvases in memory, for the host side of a script's canvas call. */
function hostCanvasFixture(identities, parents) {
    const events = []; const revs = new Map(); const live = new Map(); const files = new Map();
    const at = (sid, slot) => `${sid}:${slot}`;
    const manager = new SessionManager(undefined, null, {}, fs.mkdtempSync(path.join(os.tmpdir(), "ps-script-canvas-")));
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => identities[id] ?? null,
        getSession: async (id) => (id in parents ? { sessionId: id, parentSessionId: parents[id], sessionKind: id === WF ? "workflow" : "agent" } : null),
        getSessionEventsBefore: async (sid, _b, limit, types) => events.filter(e => e.sessionId === sid && types.includes(e.eventType)).slice(-limit).reverse().map(e => ({ data: e.data })),
        recordEvents: async (sid, evs) => { for (const e of evs) events.push({ sessionId: sid, eventType: e.eventType, data: e.data }); },
        getSessionCanvases: async (sid) => [...revs].filter(([k]) => k.startsWith(`${sid}:`)).map(([k, latestRev]) => ({ slot: Number(k.split(":").pop()), latestRev })),
        mintCanvasRev: async (sid, slot, seed) => { const n = Math.max(revs.get(at(sid, slot)) ?? 0, seed) + 1; revs.set(at(sid, slot), n); return n; },
        upsertSessionCanvas: async (sid, slot, _n, rev) => { revs.set(at(sid, slot), rev); },
        setCanvasKvManifest: async () => {},
        canvasLiveAvailable: async () => true,
        upsertCanvasLiveDoc: async (sid, slot) => { const n = { seq: (live.get(at(sid, slot))?.seq ?? 0) + 1, payload: {} }; live.set(at(sid, slot), n); return { seq: n.seq }; },
        upsertCanvasLiveTick: async (sid, slot, body) => {
            const cur = live.get(at(sid, slot)) ?? { seq: 0, payload: {} };
            const n = { seq: cur.seq + 1, payload: body.patch !== undefined ? { ...cur.payload, ...body.patch } : body.data };
            live.set(at(sid, slot), n); return n;
        },
    });
    manager.artifactStore = {
        uploadArtifact: async (sid, filename, t) => { files.set(`${sid}/${filename}`, t); },
        downloadArtifactText: async (sid, filename) => { if (!files.has(`${sid}/${filename}`)) throw new Error("missing"); return files.get(`${sid}/${filename}`); },
    };
    return { manager, live: (sid, slot = 1) => live.get(at(sid, slot))?.payload, files };
}

test("SCRIPT-CANVAS host: the Workflow draws and updates its parent's canvas; a session outside the tree is refused and unchanged", async () => {
    const OUTSIDE = "st-outside";
    const identities = { [ROOT]: USER(), [WF]: USER(), [OUTSIDE]: USER(OUTSIDE, { provider: "test", subject: "mallory" }) };
    const { manager, live, files } = hostCanvasFixture(identities, { [ROOT]: null, [WF]: ROOT, [OUTSIDE]: null });
    const drawn = await manager.runIdentityScriptCanvasTool(WF, "draw_canvas", { session_id: "parent", html: "<!doctype html><p>status</p>" });
    assert.equal(drawn.error, undefined, JSON.stringify(drawn));
    const updated = await manager.runIdentityScriptCanvasTool(WF, "update_canvas", { session_id: "parent", patch: { status: "green" } });
    assert.equal(updated.error, undefined, JSON.stringify(updated));
    assert.deepEqual(live(ROOT), { status: "green" }, "the tick landed on the parent's canvas");
    for (const [name, args] of [["draw_canvas", { session_id: OUTSIDE, html: "<p>x</p>" }], ["update_canvas", { session_id: OUTSIDE, patch: { x: 1 } }],
        ["read_canvas", { session_id: OUTSIDE }]]) {
        const refused = await manager.runIdentityScriptCanvasTool(WF, name, args);
        assert.ok(refused.error, `${name} on a session outside the tree is refused: ${JSON.stringify(refused)}`);
    }
    assert.equal(live(OUTSIDE), undefined, "nothing reached the outside session's canvas");
    assert.equal([...files.keys()].some(k => k.startsWith(`${OUTSIDE}/`)), false);
    const kv = await manager.runIdentityScriptCanvasTool(WF, "canvas_kv", { op: "get", key: "a" });
    assert.ok(kv.error, "canvas_kv is not a script canvas tool");
});
