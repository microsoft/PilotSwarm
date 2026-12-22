/**
 * Item 17: a logical identity does not change which models or model providers can be used. With the same owner, budget,
 * provider rows and Decision catalog, default, As Me (owner-bound, "user") and a third registered identity ("reader", no
 * model rows) get the same guarded invocation of decide and the same selected model and provider instance.
 *
 * Callers stay the deployment's choice: decide keeps its built-in declaration (executor = the default identity, callers
 * from toolScopeOverrides). The tests set the deployment's override for the identities they compare, and test that an
 * override that leaves one out, or is empty, refuses it at the offer and at a cached invocation.
 *
 * The provider resolution and the provider send run at the provider-owned inference boundary; admission, the ledger
 * claim and settle, callbacks and continuations stay inside the identity tree's credential guard.
 *
 * Fakes: only the Decision provider's HTTP endpoint (decide-fixtures: the real adapter over an injected fetch) and the
 * provider store rows. The SessionManager assembly, the identity policy, the guards and the decide tool are the real ones.
 *
 * Run: node --test test/unit/identity-model-parity.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { guardAgentCeilingToolHandlers } from "../../dist/managed-session.js";
import { guardIdentitySessionToolHandlers } from "../../dist/identity-sessions.js";
import {
    registerIdentity, ambientProvider, resetIdentityRegistryForTests, sealIdentityRegistry, validateToolIdentityDeclarations,
} from "../../dist/identity-registry.js";
import { assertNoStampCredentialInIdentityTree, runInIdentityTree } from "../../dist/identity-stamp-guard.js";
import { identityToolRoute } from "../../dist/identity-tool-policy.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { BASE_URL, CHOICE, fakeDecideHost, INSTANCE, QUALIFIED, SPARE, SPARE_INSTANCE } from "../helpers/decide-fixtures.mjs";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const IDENTITIES = ["default", "user", "reader"];
const SESSION = { default: "mp-default", user: "mp-user", reader: "mp-reader" };

const ALL = ["default", "user", "reader"];

/**
 * { default, user (owner-bound), reader (ambient, no model rows) }, sealed now. `decideCallers` is the deployment's
 * toolScopeOverrides entry for decide (undefined: no entry, PilotSwarm's built-in rule, callers = default).
 */
function threeIdentities(t, decideCallers) {
    resetIdentityRegistryForTests();
    registerRunAsMeIdentities();
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    sealIdentityRegistry();
    setDecideCallers(decideCallers);
    t.after(() => { resetIdentityRegistryForTests(); registerRunAsMeIdentities(); });
}

/** Replaces the deployment's toolScopeOverrides (the effective declarations are read at each call). */
function setDecideCallers(decideCallers) {
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])], tools: [], mcpServers: [],
        ...(decideCallers ? { toolScopeOverrides: { decide: decideCallers } } : {}),
    });
}

function withEnv(t, values) {
    const before = {};
    for (const [k, v] of Object.entries(values)) { before[k] = process.env[k]; process.env[k] = v; }
    t.after(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

const identityOf = (id) => {
    const which = Object.entries(SESSION).find(([, sid]) => sid === id)?.[0];
    if (!which) return null;
    return which === "user"
        ? { identity: "user", binding: "owner-token-broker", mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: id }
        : { identity: which, binding: "ambient", mode: "default", provider: null, subject: null, rootSessionId: id };
};

/**
 * A SessionManager as decide-tool-reach.test.mjs builds it (stubbed Copilot transport), with a catalog that answers each
 * session's persisted identity and the same owner for all three. `host` is the Decision host every session shares.
 */
function managerFixture(t, host) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-model-parity-"));
    const configs = new Map();
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }),
    });
    manager.setSessionCatalog({
        cmsSchema: "cms_model_parity",
        getSessionIdentity: async (id) => identityOf(id),
        getSession: async (id) => (identityOf(id) ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false } : null),
        getSessionCreationConfig: async () => null,
    });
    manager.setDecideToolHost(host);
    const open = (config) => {
        configs.set(config.sessionId, config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

const decideOf = (config) => (config.tools ?? []).find((tool) => tool.name === "decide");
const admitted = (fake) => fake.log.filter((entry) => entry[0] === "checkDecision").map(([, sessionId, model, instance]) => ({ sessionId, model, instance }));

/**
 * The decide a turn dispatches: the warm ManagedSession's own handlers for one turn, behind the same guards and in the
 * same order as ManagedSession._runTurnInner registers them (managed-session.ts: buildToolHandlers, then the identity
 * session guard, the agent ceiling guard and the tool identity check, which runs first on each call).
 */
function turnDecide(manager, sessionId) {
    return turnTool(manager, sessionId, "decide");
}

/** Any tool as a turn dispatches it (see turnDecide); `opts` are the turn options runTurn passes (modelSummary, controlToolBridge). */
function turnTool(manager, sessionId, name, opts = {}) {
    const managed = manager.sessions.get(sessionId);
    const c = managed.config;
    const counts = new Map();
    const turnState = { pendingActions: [], queuedActions: [], session: null, waitThreshold: 30, stop: new AbortController(), toolCallCounts: counts };
    const all = managed.buildToolHandlers(turnState, { toolCallCounts: counts, ...opts });
    const identityTools = c.identityRestricted === true ? guardIdentitySessionToolHandlers(all, { durableSessionId: sessionId,
        treeCanvasEnabled: c.identityTreeCanvas === true, treeWorkflowsEnabled: c.identityTreeWorkflows === true, treeFactsEnabled: c.identityTreeFacts,
        treeCanvasKvEnabled: c.identityTreeCanvasKv, treeCanvasAppsEnabled: c.identityTreeCanvasApps }, c.workflowAgentChild === true ? "workflow-agent-step" : "root") : all;
    const dispatched = managed.guardToolIdentity(guardAgentCeilingToolHandlers(identityTools, c.agentToolCeilingAllowlist));
    return dispatched.find((tool) => tool.name === name) ?? null;
}

/** Opens each identity's session; returns its decide as a turn dispatches it when the session declares decide, else null. */
async function offers(t, fake, config = { toolNames: [] }) {
    const { manager, configs } = managerFixture(t, fake.host);
    const out = {};
    for (const identity of IDENTITIES) {
        await manager.getOrCreate(SESSION[identity], structuredClone(config), { turnIndex: 0 });
        out[identity] = decideOf(configs.get(SESSION[identity])) ? turnDecide(manager, SESSION[identity]) : null;
    }
    return out;
}

test("RM-1 with the deployment admitting all three callers, decide is offered to default, As Me and a third registered identity, and each call through the session's guarded handler is admitted on the same model and provider instance, one provider call each (explicit and omitted model)", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    for (const model of [undefined, QUALIFIED, SPARE]) {
        const fake = fakeDecideHost();
        const tools = await offers(t, fake);
        const selected = {};
        for (const identity of IDENTITIES) {
            assert.ok(tools[identity], `${identity}: decide is offered`);
            const before = fake.requests.length;
            const result = await tools[identity].handler({ question: CHOICE, ...(model ? { model } : {}) }, { toolCallId: `rm1-${identity}` });
            assert.equal(result?.ok, true, `${identity} ${model ?? "(default)"}: ${JSON.stringify(result)}`);
            assert.equal(fake.requests.length - before, 1, `${identity}: one provider call`);
            const admission = admitted(fake).find((a) => a.sessionId === SESSION[identity]);
            selected[identity] = { model: admission?.model, instance: admission?.instance, source: result.model_source };
        }
        const expected = model === SPARE ? { model: SPARE, instance: SPARE_INSTANCE } : { model: QUALIFIED, instance: INSTANCE };
        assert.deepEqual(selected.default, { ...expected, source: model ? "explicit" : "cluster_decision_default" });
        assert.deepEqual(selected.user, selected.default, "As Me selects what default selects");
        assert.deepEqual(selected.reader, selected.default, "a third identity selects what default selects");
    }
});

test("RM-2 credential isolation: the decide provider resolution runs at the inference boundary; a stamp credential read in the tree outside it still throws, and nothing credential-shaped reaches the result", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const fake = fakeDecideHost();
    // The provider factory reads its credential as the real Foundry and workload-identity readers do: guarded.
    const reads = [];
    const providerFor = fake.host.providerFor;
    fake.host.providerFor = async (...args) => { assertNoStampCredentialInIdentityTree("decision provider credential"); reads.push(args[1]); return providerFor(...args); };
    const tools = await offers(t, fake);
    const result = await tools.user.handler({ question: CHOICE }, { toolCallId: "rm2-user" });
    assert.equal(result?.ok, true, JSON.stringify(result));
    assert.deepEqual(reads, [INSTANCE], "the guarded credential read ran once, at the boundary");
    assert.doesNotMatch(JSON.stringify(result), /instance-test-key|type-test-key|apiKey|secretRef|Bearer/i, "no credential in the result");
    // The guard itself is unchanged: the same read inside the tree, outside the boundary, throws.
    assert.throws(() => runInIdentityTree(SESSION.user, () => assertNoStampCredentialInIdentityTree("probe")),
        { code: "IDENTITY_STAMP_CREDENTIAL_REFUSED" });
});

/** True when a stamp credential read is refused here (the caller is in an identity tree's guarded context). */
const guarded = () => { try { assertNoStampCredentialInIdentityTree("probe"); return false; } catch (error) { return error?.code === "IDENTITY_STAMP_CREDENTIAL_REFUSED"; } };

test("RM-2b the boundary covers only provider resolution and the send: admission, the claim and settle stay guarded; the guard is back after success, rejection and interleaved calls", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const seen = [];
    const fake = fakeDecideHost();
    const store = fake.host.providerStore;
    // Each step records whether it ran in the guarded context; the provider factory and the HTTP send must not be.
    const wrap = (name, fn) => async (...args) => { seen.push([name, guarded()]); return fn(...args); };
    fake.host.providerStore = { ...store, checkDecision: wrap("checkDecision", store.checkDecision), claimInferenceOperation: wrap("claim", store.claimInferenceOperation),
        settleInferenceOperation: wrap("settle", store.settleInferenceOperation) };
    fake.host.providerFor = wrap("providerFor", fake.host.providerFor);
    const tools = await offers(t, fake);
    const call = (id) => runInIdentityTree(SESSION.user, async () => {
        const result = await tools.user.handler({ question: CHOICE }, { toolCallId: id });
        return { result, after: guarded() };
    });
    const ok = await call("rm2b-ok");
    assert.equal(ok.result?.ok, true, JSON.stringify(ok.result));
    assert.equal(ok.after, true, "the guard is back after a success");
    assert.deepEqual(Object.fromEntries(seen), { checkDecision: true, providerFor: false, claim: true, settle: true },
        "admission, claim and settle are guarded; only provider resolution is at the boundary");
    // Rejection: the provider answers 500; the guard is back and the error carries no provider detail.
    const okBody = fake.state.body;
    fake.state.status = 500;
    fake.state.body = { error: { message: "upstream failed for key instance-test-key at https://foundry-decision.example.invalid/openai/v1?api-key=secret" } };
    const failed = await call("rm2b-fail");
    assert.notEqual(failed.result?.ok, true);
    assert.equal(failed.after, true, "the guard is back after a rejection");
    assert.doesNotMatch(JSON.stringify(failed.result), /instance-test-key|api-key|secret|Authorization|Bearer|example\.invalid/i, "no raw provider error");
    fake.state.status = 200;
    fake.state.body = okBody;
    // Interleaved: two decides at once plus a stamp read between them; each continuation stays guarded.
    fake.state.delayMs = 30;
    const [a, b, between] = await Promise.all([call("rm2b-a"), call("rm2b-b"), runInIdentityTree(SESSION.user, async () => {
        await new Promise((r) => setTimeout(r, 10));
        return guarded();
    })]);
    assert.equal(a.result?.ok, true);
    assert.equal(b.result?.ok, true);
    assert.equal(a.after && b.after && between, true, "every continuation, and the read in between, is guarded");
});

test("RM-2c a denied claim sends nothing; a stamp credential read during admission still refuses the call before any send", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const fake = fakeDecideHost();
    const tools = await offers(t, fake);
    // The claim is already taken (the database's one claim per operation and attempt): no send.
    fake.host.providerStore = { ...fake.host.providerStore, claimInferenceOperation: async () => false };
    const denied = await tools.user.handler({ question: CHOICE }, { toolCallId: "rm2c-claim" });
    assert.notEqual(denied?.ok, true, JSON.stringify(denied));
    assert.equal(fake.requests.length, 0, "no provider send on a denied claim");
    // Admission that reads a stamp credential inside the tree is refused by the guard: no send.
    const fresh = fakeDecideHost();
    const freshTools = await offers(t, fresh);
    const check = fresh.host.providerStore.checkDecision;
    fresh.host.providerStore = { ...fresh.host.providerStore, checkDecision: async (...args) => { assertNoStampCredentialInIdentityTree("admission credential"); return check(...args); } };
    const refused = await runInIdentityTree(SESSION.user, () => freshTools.user.handler({ question: CHOICE }, { toolCallId: "rm2c-admission" }));
    assert.notEqual(refused?.ok, true, JSON.stringify(refused));
    assert.equal(fresh.requests.length, 0, "no provider send when admission is refused");
    assert.doesNotMatch(JSON.stringify(refused), /admission credential|stack/i, "no internal error text");
});

test("RM-3 kept restrictions: a tools ceiling without decide removes it for every identity", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const ceiling = await offers(t, fakeDecideHost(), { toolNames: [], toolCeiling: ["read_facts"] });
    for (const identity of IDENTITIES) assert.equal(ceiling[identity], null, `${identity}: the ceiling removes decide`);
});

/** A call that the caller rule refused: not ok, no admission, no provider call for that session. */
async function assertRefused(fake, tool, identity, label) {
    const before = fake.requests.length;
    const result = tool ? await tool.handler({ question: CHOICE }, { toolCallId: `${label}-${identity}` }) : null;
    assert.notEqual(result?.ok, true, `${label} ${identity}: ${JSON.stringify(result)}`);
    assert.equal(admitted(fake).filter((a) => a.sessionId === SESSION[identity]).length, 0, `${label} ${identity}: no admission`);
    assert.equal(fake.requests.length, before, `${label} ${identity}: no provider call`);
}

test("RM-3a an override that leaves an identity out, or is empty, refuses decide at the offer and at a cached invocation", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    for (const [label, callers, admittedIds] of [["exclusion", ["default", "user"], ["default", "user"]], ["empty", [], []]]) {
        // At the offer: the override is in place before the sessions open.
        threeIdentities(t, callers);
        const fake = fakeDecideHost();
        const tools = await offers(t, fake);
        for (const identity of IDENTITIES) {
            if (admittedIds.includes(identity)) {
                assert.equal((await tools[identity].handler({ question: CHOICE }, { toolCallId: `${label}-ok-${identity}` }))?.ok, true, `${label} ${identity}`);
            } else {
                await assertRefused(fake, tools[identity], identity, `${label} offer`);
            }
        }
        // At a cached invocation: decide offered under the wide override, then the deployment's override changes.
        threeIdentities(t, ALL);
        const cachedFake = fakeDecideHost();
        const cached = await offers(t, cachedFake);
        for (const identity of IDENTITIES) assert.ok(cached[identity], `${label} ${identity}: offered under the wide override`);
        setDecideCallers(callers);
        for (const identity of IDENTITIES.filter((id) => !admittedIds.includes(id))) {
            await assertRefused(cachedFake, cached[identity], identity, `${label} cached`);
        }
    }
});

test("RM-3b model parity: with no override (PilotSwarm's built-in rule) every configured identity may call decide", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, undefined);
    const fake = fakeDecideHost();
    const tools = await offers(t, fake);
    for (const identity of ["default", "user", "reader"]) {
        assert.equal((await tools[identity].handler({ question: CHOICE }, { toolCallId: `rm3b-${identity}` }))?.ok, true, identity);
    }
});

test("RM-4 real failures are the same for every identity: pre-send denials make exactly zero requests, provider 401/500 exactly the one intended request, and nothing goes to another provider or instance", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const REPLACEMENT = "00000000-0000-4000-8000-0000000000ff";
    const intended = `${BASE_URL.replace(/\/openai\/v1$/, "")}`;
    // [label, fake state, call args, expected reason (or null), expected requests, host change applied after the offer]
    const cases = [
        ["unknown model", {}, { model: "ghost:model-1" }, "model_not_eligible", 0, null],
        ["catalog read error", { readError: new Error("cms down") }, {}, "catalog_unavailable", 0, null],
        ["budget paused", { verdict: "paused" }, {}, "budget_paused", 0, null],
        ["no paying provider (instance removed)", { verdict: "no_provider" }, {}, "no_paying_provider", 0, null],
        // Interactive replacement: the catalog read pinned INSTANCE; before admission an admin replaced the row (its
        // key rotated, a new incarnation). Admission answers as the database does then, with the replacement instance.
        ["provider replaced between the read and the call", {}, {}, "provider_replaced", 0, (fake) => {
            const check = fake.host.providerStore.checkDecision;
            fake.host.providerStore = { ...fake.host.providerStore, checkDecision: async (...args) => ({ ...(await check(...args)), providerInstanceId: REPLACEMENT }) };
        }],
        ["provider 401", { status: 401, body: { error: { message: "denied" } } }, {}, null, 1, null],
        ["provider 500", { status: 500, body: { error: { message: "upstream" } } }, {}, null, 1, null],
    ];
    for (const [label, state, args, reason, requests, change] of cases) {
        const outcomes = {};
        for (const identity of IDENTITIES) {
            const fake = fakeDecideHost(state);
            const tools = await offers(t, fake);
            assert.ok(tools[identity], `${label} ${identity}: offered`);
            change?.(fake);
            const result = await tools[identity].handler({ question: CHOICE, ...args }, { toolCallId: `rm4-${identity}` });
            assert.notEqual(result?.ok, true, `${label} ${identity}: ${JSON.stringify(result)}`);
            if (reason) assert.equal(result?.error?.reason, reason, `${label} ${identity}: ${JSON.stringify(result)}`);
            assert.equal(fake.requests.length, requests, `${label} ${identity}: exactly ${requests} request(s)`);
            for (const request of fake.requests) assert.ok(String(request.url).startsWith(intended), `${label} ${identity}: the intended endpoint (${request.url})`);
            const resolved = fake.log.filter((e) => e[0] === "providerFor");
            assert.equal(resolved.length, requests, `${label} ${identity}: the provider is resolved only for the one intended call`);
            assert.ok(resolved.every((e) => e[2] === INSTANCE), `${label} ${identity}: never another instance`);
            outcomes[identity] = { code: result?.error?.code, reason: result?.error?.reason };
        }
        assert.deepEqual(outcomes.user, outcomes.default, `${label}: As Me fails as default fails`);
        assert.deepEqual(outcomes.reader, outcomes.default, `${label}: reader fails as default fails`);
    }
});


test("RM-5 the model list, a switch and a durable child's model resolve the same for every identity with the same owner", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const fake = fakeDecideHost();
    const { manager } = managerFixture(t, fake.host);
    const registry = { allProviders: [{ id: "azure-openai" }, { id: "spare" }], defaultModel: "azure-openai:chat-model",
        getModelSummaryForLLM: (allowed) => [...(allowed ?? [])].sort().join(","),
        normalize: (ref) => ref };
    manager.workerDefaults.modelProviders = registry;
    manager.sessionCatalog.providers = {
        lookupUserId: async (owner) => (owner?.subject === ALICE.subject ? 4101 : null),
        listProviders: async (actor) => (actor === 4101 ? [{ name: "azure-openai", usableByMe: true }, { name: "spare", usableByMe: true }, { name: "mine", usableByMe: false }] : []),
        allCredentials: async () => [],
    };
    const summary = {};
    for (const identity of IDENTITIES) summary[identity] = await manager.getModelSummary(SESSION[identity]);
    assert.equal(summary.default, "azure-openai,spare");
    assert.equal(summary.user, summary.default);
    assert.equal(summary.reader, summary.default);
    for (const identity of IDENTITIES) {
        await assert.rejects(manager.normalizeModelRefForSession(SESSION[identity], "mine:chat-model", { requireQualified: true }), /Unknown model/,
            `${identity}: a provider the owner cannot use is refused for every identity`);
    }
});

// ── Carried forward from plan rev 2 (rev 4 §b) ────────────────────────────────────────────────────────────────────

test("RM-3c a Workflow script step still refuses decide, for every flag set (a script uses a Decision state instead)", () => {
    for (const canvas of [false, true]) for (const workflows of [false, true]) {
        const flags = { canvas, workflows, facts: true, canvasKv: true, canvasApps: true, delegatedApp: true };
        assert.equal(identityToolRoute("decide", "script-step", flags), "refuse-script-no-session", JSON.stringify(flags));
        for (const context of ["root", "sub-agent", "workflow-agent-step"]) assert.equal(identityToolRoute("decide", context, flags), "run", `${context} ${JSON.stringify(flags)}`);
    }
});

test("RM-5a list_available_models and set_session_model through the turn's guards: the same list and the same accepted switch for every identity; a provider the owner cannot use is refused for each", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const fake = fakeDecideHost();
    const { manager } = managerFixture(t, fake.host);
    // The sessions open first (as on a worker); the provider registry stand-in then answers the model list and switch.
    for (const identity of IDENTITIES) await manager.getOrCreate(SESSION[identity], { toolNames: [] }, { turnIndex: 0 });
    const registry = { allProviders: [{ id: "azure-openai" }, { id: "spare" }], defaultModel: "azure-openai:chat-model",
        getModelSummaryForLLM: (allowed) => [...(allowed ?? [])].sort().map((p) => `${p}:chat-model`).join("\n"),
        normalize: (ref) => ref, getDescriptor: () => ({ supportedReasoningEfforts: [], supportedContextTiers: [] }) };
    manager.workerDefaults.modelProviders = registry;
    manager.normalizeModelRef = (ref) => (/^(azure-openai|spare|mine):chat-model$/.test(ref) ? ref : undefined);
    manager.sessionCatalog.providers = {
        lookupUserId: async (owner) => (owner?.subject === ALICE.subject ? 4101 : null),
        listProviders: async (actor) => (actor === 4101 ? [{ name: "azure-openai", usableByMe: true }, { name: "spare", usableByMe: true }, { name: "mine", usableByMe: false }] : []),
        allCredentials: async () => [],
    };
    const listed = {};
    const switched = {};
    for (const identity of IDENTITIES) {
        const sid = SESSION[identity];
        // runTurn passes getModelSummary as modelSummary, and a bridge whose setSessionModel resolves through
        // resolveModelSwitchConfigForSession (session-proxy.ts); only the bridge transport is a stand-in.
        const bridge = { setSessionModel: async ({ model }) => {
            try { return `[SYSTEM: Model switch accepted. continue on ${(await manager.resolveModelSwitchConfigForSession(sid, model)).model}]`; }
            catch (error) { return `[SYSTEM: set_session_model failed: ${error.message}]`; }
        } };
        const opts = { modelSummary: await manager.getModelSummary(sid), controlToolBridge: bridge };
        const list = turnTool(manager, sid, "list_available_models", opts);
        const set = turnTool(manager, sid, "set_session_model", opts);
        assert.ok(list && set, `${identity}: both offered`);
        listed[identity] = String(await list.handler({}, { toolCallId: `l-${identity}` })).split("\n\n").slice(1).join("\n\n");
        switched[identity] = String(await set.handler({ model: "spare:chat-model" }, { toolCallId: `s-${identity}` })).split("\n")[0];
        const refused = String(await turnTool(manager, sid, "set_session_model", opts).handler({ model: "mine:chat-model" }, { toolCallId: `m-${identity}` }));
        assert.match(refused, /set_session_model failed: Unknown model/, `${identity}: the owner cannot use "mine"`);
    }
    assert.equal(listed.default, "azure-openai:chat-model\nspare:chat-model");
    assert.equal(listed.user, listed.default);
    assert.equal(listed.reader, listed.default);
    assert.match(switched.default, /Model switch accepted\. continue on spare:chat-model/);
    assert.equal(switched.user, switched.default);
    assert.equal(switched.reader, switched.default);
});

test("RM-5b wrong owner: the same identity with another owner gets that owner's providers, never this one's", async (t) => {
    withEnv(t, { [FLAG]: "1" });
    threeIdentities(t, ALL);
    const { manager } = managerFixture(t, fakeDecideHost().host);
    manager.workerDefaults.modelProviders = { allProviders: [{ id: "azure-openai" }], defaultModel: "azure-openai:chat-model",
        getModelSummaryForLLM: (allowed) => [...(allowed ?? [])].sort().join(","), normalize: (ref) => ref };
    const BOB = { provider: "test", subject: "bob" };
    const owners = { [SESSION.default]: BOB, [SESSION.user]: BOB, [SESSION.reader]: BOB };
    manager.sessionCatalog.getSession = async (id) => (identityOf(id) ? { sessionId: id, owner: owners[id], state: "running", isSystem: false } : null);
    manager.sessionCatalog.providers = {
        lookupUserId: async (owner) => (owner?.subject === "alice" ? 4101 : owner?.subject === "bob" ? 4102 : null),
        listProviders: async (actor) => (actor === 4101 ? [{ name: "azure-openai", usableByMe: true }] : []),
        allCredentials: async () => [],
    };
    for (const identity of IDENTITIES) {
        assert.equal(await manager.getModelSummary(SESSION[identity]), "", `${identity}: bob's (empty) list, not alice's`);
        await assert.rejects(manager.normalizeModelRefForSession(SESSION[identity], "azure-openai:chat-model", { requireQualified: true }), /Unknown model/, identity);
    }
});
