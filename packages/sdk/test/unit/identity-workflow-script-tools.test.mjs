/**
 * WF-SCRIPT-TOOLS (design rev 3, Security PASS): a Workflow script step in a Run-as-me tree calls ado_rest as the owner.
 *
 * - One entry point: agent steps (guardIdentitySessionToolHandlers) and script steps (identity-script-tools.ts) both open
 *   the owner-token tool through openIdentityOwnerTokenTool; nothing else reads a tool's trusted delegate.
 * - Identity: the Workflow and its parent are Run-as-me sessions of one identity and one root, checked on every call;
 *   a cross-tree, other-user or as-cluster (managed) side fails closed (IDENTITY_TREE_MISMATCH) before anything runs.
 * - Consent: the owner's current approval of this tree, Workflow, revision, IR hash and tool, written only by the owner's
 *   authenticated portal call (setIdentityScriptGrant) and void after a tree or owner revoke; the owner is never asked
 *   (interactive false); without it IDENTITY_GRANT_REQUIRED.
 * - Allowlist: only brokered tools the definition declares in scriptTools (IDENTITY_TOOL_NOT_DECLARED otherwise).
 * - Audit: an attempt row (with resource and approval origin) is written before dispatch; if it fails nothing is sent.
 *   Refusals after the allowlist check are recorded too. The script sees fixed coded text, never tool or broker text.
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
import { createIdentityScriptToolCaller, setIdentityScriptGrant } from "../../dist/workflow/identity-script-tools.js";
import { createMemoryIdentityScriptToolStore } from "../../dist/workflow/identity-script-store.js";
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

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
const GRANT = { owner: ALICE, rootSessionId: ROOT, workflowSessionId: WF, revision: 1, irSha256: IR, tool: "ado_rest", resource: "ado" };
const ORIGIN = "approval-req-1";

/** A fake consent source: approves exactly the listed keys. */
function consentOf(...approved) {
    const keys = new Set(approved.map(k => JSON.stringify(k)));
    const asked = [];
    return { asked, async approval(key) {
        asked.push(key);
        return keys.has(JSON.stringify({ owner: key.owner, rootSessionId: key.rootSessionId, workflowSessionId: key.workflowSessionId,
            revision: key.revision, irSha256: key.irSha256, tool: key.tool, resource: key.resource })) ? { origin: ORIGIN } : null;
    } };
}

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
function ownerSetup(identities, hooks = {}) {
    const calls = { mi: [], broker: [], fetch: [] };
    const broker = {
        async getToken(req) {
            calls.broker.push({ ...req });
            await hooks.onGetToken?.();
            if (req.interactive === false && identities.__noToken) {
                throw Object.assign(new Error("no grant"), { code: "IDENTITY_GRANT_REQUIRED" });
            }
            return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } };
        },
        async assertCurrent() {},
    };
    const fetchImpl = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        if (hooks.fetch) return hooks.fetch(url, init);
        return new Response(JSON.stringify({ authenticatedUser: { id: "ado-alice" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const adoFetchFor = adoTools.createIdentityAdoFetch({ broker, resolveIdentity: async (id) => identities[id] ?? null, organization: ORG,
        env: { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG }, fetch: fetchImpl, log: () => {} });
    const storage = adoTools.identityToolContextStorage();
    const delegate = (handler, durableSessionId, opts) => async (args, inv) =>
        storage.run({ mode: "user", adoFetch: adoFetchFor({ ...inv, durableSessionId, interactive: opts?.interactive !== false, sendGate: opts?.sendGate }) },
            () => handler(args, inv));
    identitySessions.trustIdentityToolDelegate(delegate, "ado-fetch-v1");
    const adoRest = stubAdoRest(calls);
    adoTools.attachIdentityToolDelegates([adoRest], { delegate });
    return { calls, adoRest };
}

const catalogOf = (identities) => ({ getSessionIdentity: async (id) => identities[id] ?? null });

function callerFixture({ identities = { [WF]: USER(), [ROOT]: USER() }, parent = ROOT, declared = ["ado_rest"], consent = consentOf(GRANT), store,
    ownerTool, ownerHooks, signal = new AbortController().signal } = {}) {
    const { calls, adoRest } = ownerSetup(identities, ownerHooks);
    const st = store ?? createMemoryIdentityScriptToolStore();
    const call = createIdentityScriptToolCaller({ ownerTool: ownerTool ?? ((n) => (n === "ado_rest" ? adoRest : null)), store: st,
        ...(consent ? { consent } : {}) }, {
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

test("WFST-ENTRY agent and script callers both enter openIdentityOwnerTokenTool; only the script is non-interactive", async (t) => {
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
    assert.deepEqual(entries.map(e => [e.tool, e.durableSessionId, e.interactive]), [["ado_rest", WF, false], ["ado_rest", WF, true]]);
    assert.equal(calls.broker[0].interactive, false, "the script's token request never asks the owner");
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
    assert.match(scriptTools, /openIdentityOwnerTokenTool\(tool, ctx\.workflowSessionId, \{ interactive: false, sendGate: gate \}\)/);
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
    assert.deepEqual(store.calls.map(c => [c.owner.subject, c.rootSessionId, c.workflowSessionId, c.runId, c.nodeExecutionId, c.step, c.tool,
        c.resource, c.origin, c.outcome]), [["alice", ROOT, WF, "run-1", "nx-1", 1, "ado_rest", "ado", ORIGIN, "ok"]]);
    assert.equal(JSON.stringify(store.calls).includes(CANARY), false);
    assert.equal(JSON.stringify(store.calls).includes("connectionData"), false, "no arguments in the audit");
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
        assert.deepEqual(store.calls.map(c => [c.outcome, c.origin]), [["IDENTITY_TREE_MISMATCH", null]], `${label}: refusal audited, nothing dispatched`);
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
    assert.deepEqual([store.calls[0].workflowSessionId, store.calls[0].runId, store.calls[0].step], [WF, "run-1", 1]);
});

// ── Consent ──

test("WFST-GRANT no consent source, no approval, another revision or a failing source answer IDENTITY_GRANT_REQUIRED; nothing is asked or sent", async () => {
    const failing = { async approval() { throw new Error("consent store down"); } };
    for (const [label, consent] of [["no consent source (production default)", null], ["no approval", consentOf()],
        ["other revision", consentOf({ ...GRANT, revision: 2 })], ["other IR hash", consentOf({ ...GRANT, irSha256: "ir-sha-2" })], ["other tree", consentOf({ ...GRANT, rootSessionId: "other" })],
        ["failing source", failing]]) {
        const { call, calls, store } = callerFixture({ consent });
        const err = await codeOf(call("ado_rest", { path: "x" }));
        assert.equal(err?.code, "IDENTITY_GRANT_REQUIRED", label);
        assert.equal(calls.broker.length + calls.fetch.length + calls.mi.length, 0, `${label}: no token request`);
        assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_GRANT_REQUIRED"], label);
    }
});

test("WFST-GRANT the consent key is host-stamped: forged ids in the arguments never reach it", async () => {
    const consent = consentOf(GRANT);
    const { call } = callerFixture({ consent });
    await call("ado_rest", { path: "x", workflowSessionId: "victim", revision: 9, rootSessionId: "victim-root" });
    // Read before the audit row and again at the send boundary, with the same host-stamped key both times.
    assert.deepEqual(consent.asked, [GRANT, GRANT]);
});

test("WFST-GRANT a grant without a current owner token answers IDENTITY_GRANT_REQUIRED; the owner is not asked", async () => {
    const identities = { [WF]: USER(), [ROOT]: USER(), __noToken: true };
    const { call, calls, store } = callerFixture({ identities });
    const err = await codeOf(call("ado_rest", { path: "x" }));
    assert.equal(err?.code, "IDENTITY_GRANT_REQUIRED");
    assert.equal(err.message, "IDENTITY_GRANT_REQUIRED: tool ado_rest failed");
    assert.equal(calls.broker.length, 1);
    assert.equal(calls.broker[0].interactive, false);
    assert.equal(calls.fetch.length, 0);
    assert.equal(store.calls[0].outcome, "IDENTITY_GRANT_REQUIRED");
});

// ── Allowlist ──

/** Revoke generations as the token store keeps them: one per tree, one per owner. */
function generations() {
    const tree = new Map(); const owner = new Map();
    return {
        of: (root, who) => ({ generation: tree.get(root) ?? 0, ownerGeneration: owner.get(`${who.provider}/${who.subject}`) ?? 0 }),
        revokeTree: (root) => tree.set(root, (tree.get(root) ?? 0) + 1),
        revokeOwner: (who) => owner.set(`${who.provider}/${who.subject}`, (owner.get(`${who.provider}/${who.subject}`) ?? 0) + 1),
    };
}

/** The owner's grant route over a fake Workflow store: WF (Alice's tree, revision 1 declares ado_rest, revision 2 does not). */
function grantFixture({ identities = { [WF]: USER(), [ROOT]: USER(), "bob-wf": USER("bob-root", { provider: "test", subject: "bob" }), "m-wf": MANAGED } } = {}) {
    const gens = generations();
    const store = createMemoryIdentityScriptToolStore({ generations: gens.of });
    const revisions = { 1: { valid: true, irSha256: IR, scriptTools: ["ado_rest"] }, 2: { valid: true, irSha256: "ir-sha-2", scriptTools: [] },
        3: { valid: false, irSha256: null } };
    const workflows = {
        readDefinition: async (id) => (id === WF ? { parentSessionId: ROOT } : id === "m-wf" ? { parentSessionId: "m-root" } : null),
        readRevision: async (_id, rev) => revisions[rev] ?? null,
        readRevisionIr: async (_id, rev) => ({ scriptTools: revisions[rev].scriptTools }),
    };
    const grant = (input) => setIdentityScriptGrant({ catalog: catalogOf(identities), workflows, store },
        { owner: ALICE, workflowSessionId: WF, revision: 1, tool: "ado_rest", granted: true, ...input });
    return { gens, store, grant };
}

test("WFST-CONSENT the owner's grant (host-stamped root and IR hash) lets the script call run; the audit names the grant", async () => {
    const { store, grant } = grantFixture();
    const out = await grant();
    assert.deepEqual(out, { grantId: "1", irSha256: IR, rootSessionId: ROOT });
    const { call } = callerFixture({ consent: store, store });
    await call("ado_rest", { path: "_apis/connectionData" });
    assert.deepEqual(store.calls.map(c => [c.origin, c.outcome]), [["grant:1", "ok"]]);
});

test("WFST-CONSENT a withdrawn grant, a tree revoke, an owner revoke or a revoke before a re-grant's generation all deny", async () => {
    for (const [label, after] of [
        ["withdrawn", async (f) => { await f.grant({ granted: false }); }],
        ["tree revoke", async (f) => { f.gens.revokeTree(ROOT); }],
        ["owner revoke", async (f) => { f.gens.revokeOwner(ALICE); }],
        ["owner revoke, then a later token re-cache", async (f) => { f.gens.revokeOwner(ALICE); /* a new token is cached under the new generation */ }],
    ]) {
        const f = grantFixture();
        await f.grant();
        await after(f);
        assert.equal(await f.store.approval(GRANT), null, label);
        const { call, calls } = callerFixture({ consent: f.store, store: f.store });
        assert.equal((await codeOf(call("ado_rest", {})))?.code, "IDENTITY_GRANT_REQUIRED", label);
        assert.equal(calls.fetch.length, 0, label);
    }
    const f = grantFixture();
    await f.grant();
    f.gens.revokeTree(ROOT);
    await f.grant();
    assert.deepEqual(await f.store.approval(GRANT), { origin: "grant:2" }, "a new grant after the revoke works; the old one stays void");
});

test("WFST-CONSENT the grant names one revision and IR hash: another revision or hash is not approved", async () => {
    const { store, grant } = grantFixture();
    await grant();
    assert.equal(await store.approval({ ...GRANT, revision: 2 }), null);
    assert.equal(await store.approval({ ...GRANT, irSha256: "ir-sha-2" }), null);
    assert.equal(await store.approval({ ...GRANT, rootSessionId: "other" }), null);
    assert.equal(await store.approval({ ...GRANT, owner: { provider: "test", subject: "bob" } }), null);
});

test("WFST-CONSENT grant refusals: another user, a managed Workflow, an undeclared or non-brokered tool, an invalid revision", async () => {
    const cases = [
        ["another user's Workflow", { workflowSessionId: "bob-wf" }, "IDENTITY_TREE_MISMATCH"],
        ["as another owner", { owner: { provider: "test", subject: "bob" } }, "IDENTITY_TREE_MISMATCH"],
        ["managed (as-cluster) Workflow", { workflowSessionId: "m-wf" }, "IDENTITY_TREE_MISMATCH"],
        ["revision does not declare it", { revision: 2 }, "IDENTITY_TOOL_NOT_DECLARED"],
        ["non-brokered tool", { tool: "kusto_query_native" }, "IDENTITY_TOOL_DENIED"],
        ["invalid revision", { revision: 3 }, "WORKFLOW_REVISION_NOT_FOUND"],
        ["missing revision", { revision: 9 }, "WORKFLOW_REVISION_NOT_FOUND"],
    ];
    for (const [label, input, code] of cases) {
        const { store, grant } = grantFixture();
        assert.equal((await codeOf(grant(input)))?.code, code, label);
        assert.equal(store.grants.length, 0, label);
    }
    const parentManaged = grantFixture({ identities: { [WF]: USER(), [ROOT]: MANAGED } });
    assert.equal((await codeOf(parentManaged.grant()))?.code, "IDENTITY_TREE_MISMATCH", "a managed parent (mixed mode)");
});

test("WFST-CONSENT static: no agent tool and no script can write a grant; only the management grant method calls setIdentityScriptGrant", () => {
    const src = path.resolve(HERE, "../../src");
    const callers = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts") && /setIdentityScriptGrant\(|\.setGrant\(/.test(fs.readFileSync(p, "utf8"))) callers.push(path.relative(src, p));
    } };
    walk(src);
    assert.deepEqual(callers.sort(), ["management-client.ts", "workflow/identity-script-tools.ts"]);
});

test("WFST-ALLOW an undeclared brokered tool answers IDENTITY_TOOL_NOT_DECLARED; a non-brokered tool IDENTITY_TOOL_DENIED", async () => {
    const { call, calls, store } = callerFixture({ declared: [] });
    assert.equal((await codeOf(call("ado_rest", { path: "x" })))?.code, "IDENTITY_TOOL_NOT_DECLARED");
    assert.equal(store.calls.length, 0, "an undeclared tool is refused before identity is read");
    const other = callerFixture({ declared: ["ado_rest", "store_fact"] });
    assert.equal((await codeOf(other.call("store_fact", {})))?.code, "IDENTITY_TOOL_DENIED");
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
    const store = createMemoryIdentityScriptToolStore();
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
    assert.deepEqual(store.calls.map(c => c.outcome), ["ADO_HTTP_401"]);
    const thrower = { name: "ado_rest", identityDelegation: "ado-fetch-v1", handler: async () => { throw new Error(`boom ${CANARY}`); } };
    thrower.identityDelegate = adoRest.identityDelegate;
    const second = callerFixture({ ownerTool: () => thrower });
    const err2 = await codeOf(second.call("ado_rest", { path: "x" }));
    assert.equal(err2?.message, "IDENTITY_TOOL_FAILED: tool ado_rest failed");
    assert.equal(JSON.stringify([err, err2, store.calls, second.store.calls]).includes(CANARY), false);
});

// ── The send boundary (Security review of f05e053e5) ──

test("SEC-WFST-003 a grant withdrawn while the token is read is checked again at the send boundary: nothing is sent", async () => {
    const f = grantFixture();
    await f.grant();
    const { call, calls, store } = callerFixture({ consent: f.store, store: f.store,
        ownerHooks: { onGetToken: async () => { await f.grant({ granted: false }); } } });
    // A current token exists (the broker hands it out); only the approval was withdrawn.
    assert.equal((await codeOf(call("ado_rest", { path: "_apis/connectionData" })))?.code, "IDENTITY_GRANT_REQUIRED");
    assert.equal(calls.broker.length, 1);
    assert.equal(calls.fetch.length, 0);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_GRANT_REQUIRED"]);
    // A tree revoke in the same window denies too.
    const g = grantFixture();
    await g.grant();
    const second = callerFixture({ consent: g.store, store: g.store, ownerHooks: { onGetToken: async () => { g.gens.revokeTree(ROOT); } } });
    assert.equal((await codeOf(second.call("ado_rest", {})))?.code, "IDENTITY_GRANT_REQUIRED");
    assert.equal(second.calls.fetch.length, 0);
});

test("SEC-WFST-003 a non-interactive owner-token call without the host's send gate is refused; nothing is sent", async () => {
    const { adoRest, calls } = ownerSetup({ [WF]: USER(), [ROOT]: USER() });
    const opened = identitySessions.openIdentityOwnerTokenTool(adoRest, WF, { interactive: false });
    await assert.rejects(opened.handler({ path: "x" }, { sessionId: WF }), (e) => e.code === "IDENTITY_GRANT_REQUIRED");
    assert.equal(calls.fetch.length, 0);
});

test("SEC-WFST-004 a transport failure after dispatch is audited as unknown; a pre-send refusal is not", async () => {
    const { call, calls, store } = callerFixture({ ownerHooks: { fetch: async () => { throw new TypeError("socket hang up"); } } });
    assert.equal((await codeOf(call("ado_rest", { path: "x" })))?.code, "IDENTITY_OUTCOME_UNKNOWN");
    assert.equal(calls.fetch.length, 1);
    assert.deepEqual(store.calls.map(c => c.outcome), ["IDENTITY_OUTCOME_UNKNOWN"]);
    const g = grantFixture();
    await g.grant();
    const pre = callerFixture({ consent: g.store, store: g.store, ownerHooks: { onGetToken: async () => { await g.grant({ granted: false }); } } });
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
    const broker = { async getToken() { return { token: CANARY, expiresAt: Date.now() + 3_600_000, lease: { id: "l" } }; }, async assertCurrent() {} };
    const opts = { broker, resolveIdentity: async (id) => identities[id] ?? null, organization: ORG,
        env: { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG }, log: () => {} };
    // A stop scheduled k microtask turns after the consent check, for every k up to well past dispatch.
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
        const gate = { signal: stop.signal, check: async () => {
            let p = Promise.resolve();
            for (let i = 0; i < k; i++) p = p.then(() => {});
            p.then(() => stop.abort());
        } };
        const adoFetch = adoTools.createIdentityAdoFetch({ ...opts, fetch: fetchImpl })({ durableSessionId: WF, interactive: false, sendGate: gate });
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
function scriptActivity({ source, identities, scriptTools = ["ado_rest"], store, consent = "granted", testRun = false }) {
    const compiled = compileWorkflow(`${SCRIPT_BASE}${scriptTools.length ? `scriptTools: [${scriptTools.join(", ")}]\n` : ""}`);
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    if (consent === "granted") consent = consentOf({ ...GRANT, irSha256: compiled.irSha256 });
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
    const { calls, adoRest } = ownerSetup(identities);
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store: proxy, catalog: { getSession: async () => null, getSessionEvents: async () => [], ...catalogOf(identities) }, enabled: () => true,
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); return null; },
        openToolExecutor: async () => { reached.push("openToolExecutor"); throw new Error("openToolExecutor reached"); },
        identityScriptTools: { ownerTool: (n) => (n === "ado_rest" ? adoRest : null), store, ...(consent ? { consent } : {}) },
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

test("WFST-RUN same tree, declared and granted: the sandboxed script gets the result; the token stays on the host (canary)", async () => {
    const store = createMemoryIdentityScriptToolStore();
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
    assert.deepEqual(store.calls.map(c => [c.outcome, c.runId, c.step, c.workflowSessionId, c.origin]), [["ok", "run-1", 1, WF, ORIGIN]],
        "host-stamped run, step and session; the fd 4 request's forged ids are ignored");
    assert.equal(reached.includes("openToolExecutor") || reached.includes("resolveToolBinding"), false, "no as-cluster tool session");
    assert.equal(calls.mi.length, 0);
});

test("WFST-RUN refusals reach the script as coded errors; nothing is sent and no as-cluster executor opens", async () => {
    const cases = [
        { label: "cross-tree", identities: { [WF]: USER(), [ROOT]: USER("other") }, grant: true, code: "IDENTITY_TREE_MISMATCH" },
        { label: "mixed mode", identities: { [WF]: USER(), [ROOT]: MANAGED }, grant: true, code: "IDENTITY_TREE_MISMATCH" },
        { label: "ungranted", identities: { [WF]: USER(), [ROOT]: USER() }, grant: false, code: "IDENTITY_GRANT_REQUIRED" },
        { label: "undeclared", identities: { [WF]: USER(), [ROOT]: USER() }, grant: true, scriptTools: [], code: "IDENTITY_TOOL_NOT_DECLARED" },
    ];
    for (const c of cases) {
        const store = createMemoryIdentityScriptToolStore();
        const { runScript, reached, calls } = scriptActivity({ source: PROBE, identities: c.identities, store,
            consent: c.grant ? "granted" : null, ...(c.scriptTools ? { scriptTools: c.scriptTools } : {}) });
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
