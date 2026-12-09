/**
 * WF-SCRIPT-TOOLS (design rev 3, Security PASS): a Workflow script step in a Run-as-me tree calls ado_rest as the owner.
 *
 * - One entry point: agent steps (guardIdentitySessionToolHandlers) and script steps (identity-script-tools.ts) both open
 *   the owner-token tool through openIdentityOwnerTokenTool; nothing else reads a tool's trusted delegate.
 * - Identity: the Workflow and its parent are Run-as-me sessions of one identity and one root, checked on every call;
 *   a cross-tree, other-user or as-cluster (managed) side fails closed (IDENTITY_TREE_MISMATCH) before anything runs.
 * - Consent: the one Allow prompt, exactly as for agent steps. A script call asks the token broker like an agent tool does:
 *   a stored-token hit is used, a miss asks the owner (identity.token_approval_requested) per session tree and service. There is
 *   no stored per-step or per-tool grant and no grant-only mode.
 * - Allowlist: only brokered tools the definition declares in scriptTools (IDENTITY_TOOL_NOT_DECLARED otherwise).
 * - Audit (AUDIT-1, setting on): the delegate's one writer records an attempt row (with resource, run and step) before
 *   dispatch; if it fails nothing is sent. Refusals after the allowlist check are recorded too. The script sees fixed coded text, never tool or broker text.
 * - Canary: the fake token never reaches the sandbox env, the script's output or errors, the audit or events.
 *
 * The "runtime" tests run a real script in the credential-scrubbed sandbox (needs unshare and user namespaces).
 *
 * Run: node --test test/unit/identity-workflow-script-tools.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileWorkflow, parseWorkflowIr } from "../../dist/workflow/compiler.js";
import { registerWorkflow, ROOT_SCOPE, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import * as adoTools from "../../dist/identity-ado-tools.js";
import { createIdentityScriptToolCaller } from "../../dist/workflow/identity-script-tools.js";
import { SessionManager } from "../../dist/session-manager.js";
import { createIdentityToolAudit, createMemoryIdentityToolCallStore } from "../../dist/identity-tool-audit.js";
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";
import { setup as brokerSetup, BROKER_OWNER, BROKER_TREE } from "../support/identity-token-broker-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.wfst-ado-canary.sig";
const ORG = "contoso";
const ALICE = { provider: "test", subject: "alice" };
const ROOT = "st-root";
const WF = "st-wf";
const USER = (root = ROOT, who = ALICE) => ({ mode: "user", provider: who.provider, subject: who.subject, rootSessionId: root });
const MANAGED = { mode: "managed", provider: null, subject: null, rootSessionId: "managed-root" };
const IR = "ir-sha-1";

process.env[FLAG] = "1";

/** The application's ado_rest stand-in: the identity context's adoFetch when one is active, the cluster credential otherwise. */
function stubAdoRest(calls) {
    return {
        name: "ado_rest",
        description: "Call the Azure DevOps REST API.",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        identityDelegation: "ado-fetch-v1",
        handler: async (args) => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            const url = `https://dev.azure.com/${ORG}/${args.path}`;
            if (!ctx) { calls.mi.push(url); return { url, status: 200, body: { authenticatedUser: { id: "cluster-mi" } } }; }
            const res = await ctx.adoFetch(url, { method: "GET", headers: { Accept: "application/json" } });
            return { url, status: res.status, ok: res.ok, body: await res.json() };
        },
    };
}

/** A trusted owner delegate (the createIdentityAdoDelegation wrapper) over a fake broker that hands out the canary. */
function ownerSetup(identities, hooks = {}, audit = null) {
    const calls = { mi: [], broker: [], fetch: [] };
    const broker = {
        async getToken(req) {
            calls.broker.push({ ...req });
            await hooks.onGetToken?.();
            return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } };
        },
        async assertCurrent() { await hooks.assertCurrent?.(); },
    };
    const fetchImpl = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        if (hooks.fetch) return hooks.fetch(url, init);
        return new Response(JSON.stringify({ authenticatedUser: { id: "ado-alice" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const adoFetchFor = adoTools.createIdentityAdoFetch({ broker, audit, resolveIdentity: async (id) => identities[id] ?? null, organization: ORG,
        env: { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG }, fetch: fetchImpl, log: () => {} });
    const storage = adoTools.identityToolContextStorage();
    const delegate = (handler, durableSessionId, opts) => async (args, inv) =>
        storage.run({ mode: "user", adoFetch: adoFetchFor({ ...inv, durableSessionId, sendGate: opts?.sendGate, identityWorkflow: opts?.workflow }) },
            () => handler(args, inv));
    identitySessions.trustIdentityToolDelegate(delegate, "ado-fetch-v1");
    const adoRest = stubAdoRest(calls);
    adoTools.attachIdentityToolDelegates([adoRest], { delegate });
    return { calls, adoRest };
}

const catalogOf = (identities) => ({ getSessionIdentity: async (id) => identities[id] ?? null });

function callerFixture({ identities = { [WF]: USER(), [ROOT]: USER() }, parent = ROOT, declared = ["ado_rest"], store,
    ownerTool, ownerHooks, signal = new AbortController().signal, canvas } = {}) {
    const st = store ?? createMemoryIdentityToolCallStore();
    const audit = createIdentityToolAudit(st);
    const { calls, adoRest } = ownerSetup(identities, ownerHooks, audit);
    const call = createIdentityScriptToolCaller({ ownerTool: ownerTool ?? ((n) => (n === "ado_rest" ? adoRest : null)), audit, ...(canvas ? { canvas } : {}) }, {
        catalog: catalogOf(identities), parentSessionIdOf: async () => parent, workflowSessionId: WF, runId: "run-1", revision: 1,
        irSha256: IR, nodeExecutionId: "nx-1", step: 1, declaredTools: declared, signal,
    });
    return { call, calls, store: st, identities };
}

async function codeOf(promise) {
    try { await promise; return null; } catch (error) { return { code: error.code, message: error.message }; }
}

function observeEntries(t) {
    const entries = [];
    identitySessions.__observeIdentityOwnerTokenEntryForTests((e) => entries.push(e));
    t.after(() => identitySessions.__observeIdentityOwnerTokenEntryForTests(null));
    return entries;
}

// ── One entry point ──

test("WFST-ENTRY agent and script callers both enter openIdentityOwnerTokenTool, both interactive (the same Allow prompt)", async (t) => {
    const entries = observeEntries(t);
    const { call, calls, adoRest } = { ...callerFixture(), adoRest: null };
    // Script caller.
    const out = await call("ado_rest", { path: "_apis/connectionData" });
    assert.equal(out.status, 200);
    // Agent caller: the guard of an identity session's tools.
    const { adoRest: agentTool } = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    const [guarded] = identitySessions.guardIdentitySessionToolHandlers([agentTool], { durableSessionId: WF });
    const agentOut = await guarded.handler({ path: "_apis/connectionData" }, { sessionId: WF, toolCallId: "agent-1", toolName: "ado_rest" });
    assert.equal(JSON.stringify(agentOut).includes(CANARY), false, "canary: the agent step's result carries no token");
    assert.equal(JSON.stringify(out).includes(CANARY), false, "canary: the script step's result carries no token");
    assert.deepEqual(entries.map(e => [e.tool, e.durableSessionId, e.interactive]), [["ado_rest", WF, true], ["ado_rest", WF, true]]);
    assert.equal("interactive" in calls.broker[0], false, "the script's token request is the agent's request: it may ask the owner");
    assert.equal(calls.mi.length, 0, "never the cluster identity");
    void adoRest;
});

test("WFST-ENTRY static: only openIdentityOwnerTokenTool reads a tool's trusted delegate", () => {
    const src = path.resolve(HERE, "../../src");
    const readers = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (p.endsWith(".ts")) {
                fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => {
                    if (/identityDelegate\b/.test(line) && !/^\s*(\*|\/\/)/.test(line)
                        && !/delete t\.identityDelegate|t\.identityDelegate = delegate/.test(line)) readers.push(`${path.relative(src, p)}:${i + 1}`);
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
    assert.doesNotMatch(scriptTools, /createIdentityTokenBroker|getToken\(|adoFetch|identityToolContextStorage|trustedDelegateFor/, "no second token path");
    // The identity tool context (which carries adoFetch) is entered only by the delegation factory.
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
    assert.deepEqual(runners, ["identity-ado-tools.ts"]);
    const ado = fs.readFileSync(path.join(src, "identity-ado-tools.ts"), "utf8");
    const factory = ado.indexOf("export function createIdentityAdoDelegation");
    assert.ok(factory > 0);
    for (const m of ado.matchAll(/storage\.run\(/g)) assert.ok(m.index > factory, "storage.run only inside createIdentityAdoDelegation");
});

test("WFST-ENTRY an untrusted delegate is refused (IDENTITY_SESSION_DENIED) and the handler never runs", async () => {
    const ran = [];
    const tool = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => { ran.push(1); return "ran"; } };
    tool.identityDelegate = (handler) => handler;
    const { call, store } = callerFixture({ ownerTool: () => tool });
    const err = await codeOf(call("ado_rest", { path: "x" }));
    assert.equal(err?.code, "IDENTITY_SESSION_DENIED");
    assert.equal(err.message, "IDENTITY_SESSION_DENIED: tool ado_rest failed", "fixed coded text only");
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_SESSION_DENIED"]);
    assert.deepEqual(ran, []);
});

// ── Identity ──

test("WFST-ID same tree: the call runs as the owner with the token on the host, and is audited", async () => {
    const { call, calls, store } = callerFixture();
    const out = await call("ado_rest", { path: "_apis/connectionData" });
    assert.equal(out.body.authenticatedUser.id, "ado-alice");
    assert.equal(calls.fetch.length, 1);
    assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`, "the host sent the owner's token");
    assert.equal(JSON.stringify(out).includes(CANARY), false, "the result carries no token");
    assert.deepEqual(store.calls.map(c => [c.owner.subject, c.rootSessionId, c.sessionId, c.runId, c.nodeExecutionId, c.step, c.tool,
        c.resource, c.outcome]), [["alice", ROOT, WF, "run-1", "nx-1", 1, "ado_rest", "ado", "ok"]]);
    assert.equal("origin" in store.calls[0], false, "no grant reference in the audit");
    assert.equal(JSON.stringify(store.calls).includes(CANARY), false);
    // UX-2: the base URL is the one argument the audit keeps; no query and no body.
    assert.match(store.calls[0].baseUrl, /^https:\/\/dev\.azure\.com\/[^?#]+\/_apis\/connectionData$/);
    const withoutBase = store.calls.map(({ baseUrl: _b, ...c }) => c);
    assert.equal(JSON.stringify(withoutBase).includes("connectionData"), false, "no other argument in the audit");
});

test("WFST-ID cross-tree, other user, managed parent or managed Workflow (mixed mode) fail closed before any send", async () => {
    const cases = {
        "cross-tree parent": { [WF]: USER(), [ROOT]: USER("other-root") },
        "other user's parent": { [WF]: USER(), [ROOT]: USER(ROOT, { provider: "test", subject: "mallory" }) },
        "as-cluster parent": { [WF]: USER(), [ROOT]: MANAGED },
        "as-cluster Workflow": { [WF]: MANAGED, [ROOT]: USER() },
        "unknown parent": { [WF]: USER() },
    };
    for (const [label, identities] of Object.entries(cases)) {
        const { call, calls, store } = callerFixture({ identities });
        const err = await codeOf(call("ado_rest", { path: "x" }));
        assert.equal(err?.code, "IDENTITY_TREE_MISMATCH", label);
        assert.equal(calls.broker.length + calls.fetch.length + calls.mi.length, 0, `${label}: nothing sent`);
        assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_TREE_MISMATCH"], `${label}: refusal audited, nothing dispatched`);
    }
});

test("WFST-ID an identity change between calls of one script run fails closed", async () => {
    const identities = { [WF]: USER(), [ROOT]: USER() };
    const { call, calls } = callerFixture({ identities });
    await call("ado_rest", { path: "a" });
    identities[WF] = { ...USER(), incarnation: "reused" };
    identities[ROOT] = { ...USER(), incarnation: "reused" };
    const err = await codeOf(call("ado_rest", { path: "b" }));
    assert.equal(err?.code, "IDENTITY_TREE_MISMATCH");
    assert.equal(calls.fetch.length, 1);
});

test("WFST-ID forged session, run or step ids in the arguments are ignored", async () => {
    const { call, calls, store } = callerFixture();
    await call("ado_rest", { path: "_apis/connectionData", sessionId: "victim", workflowSessionId: "victim", runId: "r-x", step: 99,
        durableSessionId: "victim" });
    assert.equal(calls.broker[0].sessionId, WF);
    assert.equal(calls.broker[0].rootSessionId, ROOT);
    assert.deepEqual([store.calls[0].sessionId, store.calls[0].runId, store.calls[0].step], [WF, "run-1", 1]);
});

// ── Consent: the one Allow prompt ──

test("WFST-CONSENT no grant row and no consent source: the call reaches the broker as an agent call does and sends the delegated token", async () => {
    const { call, calls, store } = callerFixture();
    const out = await call("ado_rest", { path: "_apis/connectionData" });
    assert.equal(out.status, 200);
    assert.equal(calls.broker.length, 1);
    assert.equal(calls.broker[0].interactive, undefined, "no grant-only mode: the broker may ask the owner");
    assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`, "the session's delegated token");
    assert.equal(calls.mi.length, 0, "never the cluster identity");
    assert.deepEqual(store.calls.map(c => c.outcome), ["ok"]);
    assert.equal(typeof store.setGrant, "undefined");
    assert.equal(typeof store.approval, "undefined");
});

/** A script caller over the real token broker (memory store, fixture key vault): the Allow prompt is the broker's. */
async function brokerCaller({ onSleep, approvalTimeoutMs } = {}) {
    const b = await brokerSetup({ onSleep, ...(approvalTimeoutMs ? { options: { approvalTimeoutMs } } : {}) });
    const who = { provider: BROKER_OWNER.provider, subject: BROKER_OWNER.subject };
    const identities = { [WF]: USER(BROKER_TREE, who), [BROKER_TREE]: USER(BROKER_TREE, who) };
    const fetched = [];
    const store = createMemoryIdentityToolCallStore();
    const audit = createIdentityToolAudit(store);
    const adoFetchFor = adoTools.createIdentityAdoFetch({ broker: b.broker, audit, resolveIdentity: async (id) => identities[id] ?? null, organization: ORG,
        env: { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG }, log: () => {},
        fetch: async (url, init) => {
            fetched.push(new Headers(init?.headers).get("authorization"));
            return new Response(JSON.stringify({ authenticatedUser: { id: "ado-alice" } }), { status: 200, headers: { "content-type": "application/json" } });
        } });
    const storage = adoTools.identityToolContextStorage();
    const delegate = (handler, durableSessionId, opts) => async (args, inv) =>
        storage.run({ mode: "user", adoFetch: adoFetchFor({ ...inv, durableSessionId, sendGate: opts?.sendGate, identityWorkflow: opts?.workflow }) },
            () => handler(args, inv));
    identitySessions.trustIdentityToolDelegate(delegate, "ado-fetch-v1");
    const adoRest = stubAdoRest({ mi: [] });
    adoTools.attachIdentityToolDelegates([adoRest], { delegate });
    const call = createIdentityScriptToolCaller({ ownerTool: (n) => (n === "ado_rest" ? adoRest : null), audit }, {
        catalog: catalogOf(identities), parentSessionIdOf: async () => BROKER_TREE, workflowSessionId: WF, runId: "run-1", revision: 1,
        irSha256: IR, nodeExecutionId: "nx-1", step: 1, declaredTools: ["ado_rest"], signal: new AbortController().signal,
    });
    return { b, call, fetched, store };
}

test("WFST-CONSENT a stored-token miss raises the normal Allow prompt; after the owner allows it the delegated token is sent", async () => {
    const BEARER = "eyJ0eXAiOiJKV1QiLCJhbGciOiJub25lIn0.eyJzY3AiOiJ2c28uY29kZSJ9.CANARY-wfst-allow";
    let handed = false;
    const { b, call, fetched, store } = await brokerCaller({ onSleep: async (c, clock) => {
        if (handed || c.store.requests.size === 0) return;
        handed = true;
        // The fetch checks expiry against the real clock; the broker against its fake one.
        await c.handOff(BEARER, Math.max(clock, Date.now()) + 60 * 60_000);
    } });
    const out = await call("ado_rest", { path: "_apis/connectionData" });
    assert.equal(out.status, 200);
    assert.deepEqual(b.allEvents.filter(e => e.sessionId === WF).map(e => e.eventType), ["identity.token_approval_requested"],
        "the script's call asks the owner in its own session, as an agent call does");
    assert.equal(JSON.stringify(b.allEvents).includes("CANARY-wfst-allow"), false, "no token in the prompt");
    assert.deepEqual(fetched, [`Bearer ${BEARER}`]);
    assert.deepEqual(store.calls.map(c => c.outcome), ["ok"]);
    // The approval is per tree and service: the next call reuses it without asking again.
    await call("ado_rest", { path: "_apis/connectionData" });
    assert.equal(b.allEvents.filter(e => e.sessionId === WF).length, 1);
    assert.equal(fetched.length, 2);
});

test("WFST-CONSENT the owner's deny ends the call with IDENTITY_TOKEN_APPROVAL_DENIED; nothing is sent", async () => {
    let answered = false;
    const { call, fetched, store } = await brokerCaller({ onSleep: async (c) => {
        if (answered || c.store.requests.size === 0) return;
        answered = true;
        const request = [...c.store.requests.values()].at(-1);
        c.store.putHandoff(request.requestId, { status: "denied", expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration });
    } });
    assert.equal((await codeOf(call("ado_rest", { path: "x" })))?.code, "IDENTITY_TOKEN_APPROVAL_DENIED");
    assert.deepEqual(fetched, []);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_TOKEN_APPROVAL_DENIED"]);
});

test("WFST-CONSENT static: no per-step or per-tool grant remains in the SDK, API, portal or host", () => {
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

test("WFST-ALLOW an undeclared brokered tool answers IDENTITY_TOOL_NOT_DECLARED; a non-brokered tool IDENTITY_TOOL_DENIED", async () => {
    const { call, calls, store } = callerFixture({ declared: [] });
    assert.equal((await codeOf(call("ado_rest", { path: "x" })))?.code, "IDENTITY_TOOL_NOT_DECLARED");
    assert.equal(store.calls.length, 0, "an undeclared tool is refused before identity is read");
    const other = callerFixture({ declared: ["ado_rest", "store_fact"] });
    assert.equal((await codeOf(other.call("store_fact", {})))?.code, "IDENTITY_FACTS_DISABLED");
    assert.equal(calls.broker.length + other.calls.broker.length, 0);
});

test("WFST-ALLOW the compiler keeps scriptTools in the IR; without it the IR hash is unchanged", () => {
    const base = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: poller, version: "1.0.0" }
initial: poll
states:
  poll: { type: script, runtime: node, source: "await setResult('done', {});", timeoutSeconds: 30, transition: { next: { done: finish } } }
  finish: { type: terminal, outcome: succeeded }
`;
    const plain = compileWorkflow(base);
    assert.equal(plain.valid, true, JSON.stringify(plain.diagnostics));
    assert.equal("scriptTools" in plain.ir, false);
    const declared = compileWorkflow(`${base}scriptTools: [ado_rest, ado_rest]\n`);
    assert.equal(declared.valid, true, JSON.stringify(declared.diagnostics));
    assert.deepEqual(declared.ir.scriptTools, ["ado_rest"]);
    assert.notEqual(declared.irSha256, plain.irSha256);
    assert.deepEqual(parseWorkflowIr(JSON.parse(JSON.stringify(declared.ir))).scriptTools, ["ado_rest"]);
    for (const bad of ["scriptTools: ado_rest", "scriptTools: [1]", "scriptTools: ['Bad Name']"]) {
        const out = compileWorkflow(`${base}${bad}\n`);
        assert.equal(out.valid, false, bad);
        assert.ok(out.diagnostics.some(d => d.code === "WORKFLOW_FIELD_INVALID" && d.path === "scriptTools"), bad);
    }
});

// ── Audit ──

test("WFST-AUDIT an audit write that fails sends nothing (IDENTITY_AUDIT_UNAVAILABLE)", async () => {
    const store = createMemoryIdentityToolCallStore();
    store.recordAttempt = async () => { throw new Error("db down"); };
    const { call, calls } = callerFixture({ store });
    assert.equal((await codeOf(call("ado_rest", { path: "x" })))?.code, "IDENTITY_AUDIT_UNAVAILABLE");
    assert.equal(calls.broker.length + calls.fetch.length, 0);
});

test("WFST-AUDIT a failing tool reaches the script as fixed coded text; its text (even a token) does not", async () => {
    const leaky = { name: "ado_rest", identityDelegation: "ado-fetch-v1",
        handler: async () => ({ resultType: "failure", code: "ADO_HTTP_401", textResultForLlm: `denied for Bearer ${CANARY}` }) };
    const { adoRest } = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    leaky.identityDelegate = adoRest.identityDelegate;
    const { call, store } = callerFixture({ ownerTool: () => leaky });
    const err = await codeOf(call("ado_rest", { path: "x" }));
    assert.equal(err?.message, "ADO_HTTP_401: tool ado_rest failed");
    assert.deepEqual(store.calls, [], "the audit is the delegate's fetch: a tool that sent no request writes no row");
    const thrower = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => { throw new Error(`boom ${CANARY}`); } };
    thrower.identityDelegate = adoRest.identityDelegate;
    const second = callerFixture({ ownerTool: () => thrower });
    const err2 = await codeOf(second.call("ado_rest", { path: "x" }));
    assert.equal(err2?.message, "IDENTITY_TOOL_FAILED: tool ado_rest failed");
    assert.equal(JSON.stringify([err, err2, store.calls, second.store.calls]).includes(CANARY), false);
});

// ── The send boundary (Security review of f05e053e5) ──

test("SEC-WFST-003 a tree revoke while the token is read is checked again at the send boundary: nothing is sent", async () => {
    const revoked = () => { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); };
    const { call, calls, store } = callerFixture({ ownerHooks: { assertCurrent: revoked } });
    assert.equal((await codeOf(call("ado_rest", { path: "_apis/connectionData" })))?.code, "IDENTITY_TOKEN_REVOKED");
    assert.equal(calls.broker.length, 1);
    assert.equal(calls.fetch.length, 0);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_TOKEN_REVOKED"]);
});

test("SEC-WFST-003 an interactive:false option is not a mode: the owner-token call is the ordinary interactive one", async () => {
    const { adoRest, calls } = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    const opened = identitySessions.openIdentityOwnerTokenTool(adoRest, WF, { interactive: false });
    const out = await opened.handler({ path: "x" }, { sessionId: WF, interactive: false });
    assert.equal(out.status, 200);
    assert.equal("interactive" in calls.broker[0], false);
    assert.equal(calls.fetch.length, 1);
});

test("SEC-WFST-004 a transport failure after dispatch is audited as unknown; a pre-send refusal is not", async () => {
    const { call, calls, store } = callerFixture({ ownerHooks: { fetch: async () => { throw new TypeError("socket hang up"); } } });
    assert.equal((await codeOf(call("ado_rest", { path: "x" })))?.code, "IDENTITY_OUTCOME_UNKNOWN");
    assert.equal(calls.fetch.length, 1);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_OUTCOME_UNKNOWN"]);
    const pre = callerFixture({ ownerHooks: { assertCurrent: () => { throw Object.assign(new Error("revoked"), { code: "IDENTITY_TOKEN_REVOKED" }); } } });
    await codeOf(pre.call("ado_rest", { path: "x" }));
    assert.equal(pre.calls.fetch.length, 0);
    assert.notEqual(pre.store.calls[0].outcome, "IDENTITY_OUTCOME_UNKNOWN");
});

test("SEC-WFST-005 a stopped script run cannot start an owner request, before or during the token read", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const before = callerFixture({ signal: stopped.signal });
    assert.equal((await codeOf(before.call("ado_rest", { path: "x" })))?.code, "IDENTITY_SCRIPT_STOPPED");
    assert.equal(before.calls.fetch.length + before.calls.broker.length, 0);
    const stop = new AbortController();
    const during = callerFixture({ signal: stop.signal, ownerHooks: { onGetToken: async () => { stop.abort(); } } });
    assert.equal((await codeOf(during.call("ado_rest", { path: "x" })))?.code, "IDENTITY_SCRIPT_STOPPED");
    assert.equal(during.calls.fetch.length, 0);
    assert.deepEqual(during.store.calls.map(c => c.outcome), ["IDENTITY_SCRIPT_STOPPED"]);
});

test("SEC-WFST-005 the stop signal holds from the gate to the end of the request: a stop before send sends nothing, a stop during send aborts it", async () => {
    const identities = { [WF]: USER(), [ROOT]: USER() };
    let scheduleStop = () => {};
    const broker = { async getToken() { return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "l" } }; },
        async assertCurrent() { scheduleStop(); } };
    const opts = { broker, resolveIdentity: async (id) => identities[id] ?? null, organization: ORG,
        env: { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG }, log: () => {} };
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
        const adoFetch = adoTools.createIdentityAdoFetch({ ...opts, fetch: fetchImpl })({ durableSessionId: WF, sendGate: gate });
        const result = await codeOf(adoFetch(`https://dev.azure.com/${ORG}/_apis/connectionData`, { method: "GET" }));
        assert.ok(stop.signal.aborted, `k=${k}: the stop fired`);
        for (const s of sent) assert.equal(s.stoppedAtSend, false, `k=${k}: a stopped run never reaches fetch`);
        if (sent.length === 0) assert.equal(result?.code, "IDENTITY_SCRIPT_STOPPED", `k=${k}`);
        else {
            assert.equal(sent[0].signal.aborted, true, `k=${k}: a stop during the request aborts its signal`);
            assert.ok(result, `k=${k}: the aborted request does not answer`);
        }
    }
});

test("SEC-WFST-005 a stop during an owner request aborts it and is audited as unknown", async () => {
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
    assert.equal((await codeOf(inFlight.call("ado_rest", { path: "x" })))?.code, "IDENTITY_OUTCOME_UNKNOWN");
    assert.equal(inFlight.calls.fetch.length, 1);
    assert.equal(fetchSignal.aborted, true, "the stop aborts the in-flight request");
    assert.deepEqual(inFlight.store.calls.map(c => c.outcome), ["IDENTITY_OUTCOME_UNKNOWN"]);
});

test("SEC-WFST-005 static: the runtime hands the run's stop signal to the script caller", () => {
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

/** The runScript activity over a fake store (as identity-workflows-isolation.test.mjs), with the WF-SCRIPT-TOOLS deps. */
function scriptActivity({ source, identities, scriptTools = ["ado_rest"], store, testRun = false, canvas }) {
    const compiled = compileWorkflow(`${SCRIPT_BASE}${scriptTools.length ? `scriptTools: [${scriptTools.join(", ")}]\n` : ""}`);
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
    const audit = store ? createIdentityToolAudit(store) : null;
    const { calls, adoRest } = ownerSetup(identities, {}, audit);
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store: proxy, catalog: { getSession: async () => null, getSessionEvents: async () => [], ...catalogOf(identities) }, enabled: () => true,
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); return null; },
        openToolExecutor: async () => { reached.push("openToolExecutor"); throw new Error("openToolExecutor reached"); },
        identityScriptTools: { ownerTool: (n) => (n === "ado_rest" ? adoRest : null), audit, ...(canvas ? { canvas } : {}) },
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
try { out.ado = await callTool("ado_rest", { path: "_apis/connectionData" }); } catch (e) { out.err = { code: e.code ?? null, message: e.message }; }
try { out.fd = require("fs").readdirSync("/proc/self/fd").join(","); } catch { out.fd = null; }
await setResult("done", out);`;

test("WFST-RUN same tree and declared, no grant row: the sandboxed script gets the result; the token stays on the host (canary)", async () => {
    const store = createMemoryIdentityToolCallStore();
    const forged = PROBE.replace('{ path: "_apis/connectionData" }', '{ path: "_apis/connectionData", runId: "forged", step: 99, workflowSessionId: "victim" }');
    const { runScript, reached, calls, events } = scriptActivity({ source: forged, identities: { [WF]: USER(), [ROOT]: USER() }, store });
    const answer = await runScript();
    const text = JSON.stringify(answer);
    const out = succeeded(answer, "same tree");
    assert.equal(out.err, undefined, JSON.stringify(out.err));
    assert.equal(out.ado.body.authenticatedUser.id, "ado-alice");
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

test("WFST-RUN refusals reach the script as coded errors; nothing is sent and no as-cluster executor opens", async () => {
    const cases = [
        { label: "cross-tree", identities: { [WF]: USER(), [ROOT]: USER("other") }, code: "IDENTITY_TREE_MISMATCH" },
        { label: "mixed mode", identities: { [WF]: USER(), [ROOT]: MANAGED }, code: "IDENTITY_TREE_MISMATCH" },
        { label: "undeclared", identities: { [WF]: USER(), [ROOT]: USER() }, scriptTools: [], code: "IDENTITY_TOOL_NOT_DECLARED" },
    ];
    for (const c of cases) {
        const store = createMemoryIdentityToolCallStore();
        const { runScript, reached, calls } = scriptActivity({ source: PROBE, identities: c.identities, store,
            ...(c.scriptTools ? { scriptTools: c.scriptTools } : {}) });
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

// ── BUG-2: display-only tree canvas from a Run-as-me script step ──

/** A host canvas hook that records each call and answers like SessionManager.runIdentityScriptCanvasTool. */
function canvasHook() {
    const seen = [];
    return { seen, canvas: async (name, args, opts) => { seen.push({ name, args, workflowSessionId: opts.workflowSessionId }); return { updated: true }; } };
}

test("BUG2-SCRIPT-CANVAS a script's update_canvas on its parent runs host-side as the Workflow; no broker, no audit row", async () => {
    const hook = canvasHook();
    const { call, calls, store } = callerFixture({ canvas: hook.canvas });
    assert.deepEqual(await call("update_canvas", { session_id: "parent", patch: { n: 1 } }), { updated: true });
    assert.deepEqual(hook.seen, [{ name: "update_canvas", args: { session_id: "parent", patch: { n: 1 } }, workflowSessionId: WF }]);
    for (const name of ["draw_canvas", "read_canvas", "show_canvas"]) await call(name, { session_id: "parent" });
    assert.deepEqual(hook.seen.map(s => s.name), ["update_canvas", "draw_canvas", "read_canvas", "show_canvas"]);
    assert.equal(calls.broker.length + calls.fetch.length + calls.mi.length, 0, "a display-only canvas uses no credential");
    assert.equal(store.calls.length, 0, "no audit row: the call uses no credential");
});

test("BUG2-SCRIPT-CANVAS a Workflow outside its parent's Run-as-me tree, or under a regular parent, never reaches the canvas", async () => {
    for (const identities of [{ [WF]: USER(), [ROOT]: USER("other-root") }, { [WF]: USER(), [ROOT]: USER(ROOT, { provider: "test", subject: "mallory" }) },
        { [WF]: USER(), [ROOT]: MANAGED }]) {
        const hook = canvasHook();
        const { call } = callerFixture({ identities, canvas: hook.canvas });
        assert.equal((await codeOf(call("update_canvas", { session_id: "parent", patch: {} })))?.code, "IDENTITY_TREE_MISMATCH");
        assert.equal(hook.seen.length, 0);
    }
});

test("BUG2-SCRIPT-CANVAS canvas_kv and the canvas app tools stay refused; other tree-local tools stay refused in scripts", async () => {
    const hook = canvasHook();
    const { call } = callerFixture({ canvas: hook.canvas, declared: ["ado_rest", "canvas_kv", "store_fact"] });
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

test("BUG2-SCRIPT-CANVAS runtime: a sandboxed script's update_canvas reaches the host canvas hook; canvas_kv is a coded error", async () => {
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
    const manager = new SessionManager(undefined, null, {}, fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "ps-script-canvas-")));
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

test("BUG2-SCRIPT-CANVAS host: the Workflow draws and updates its parent's canvas; a session outside the tree is refused and unchanged", async () => {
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
