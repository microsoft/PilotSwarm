/**
 * W6 (owner decision STEP-KINDS-IDENTITY) and item 17 (a logical identity does not change which models or model providers
 * can be used): a Workflow step runs under its tree's one identity, and Decision eligibility is the same for every identity.
 *
 * U3 Decision parity: default, As Me (owner-bound) and a third registered identity, with the same owner, budget and
 *    credentials and no identity model rows, get the same answer from the same pinned model and provider instance, the same
 *    behaviour under simulated redelivery, the same failure on a provider error (never the other provider), the same
 *    refusal with no call when the saved instance was replaced, and the same Start pins for an explicit and an omitted
 *    (cluster default) model; an unknown model starts nothing for any of them.
 * U5 Spawn: a spawn state's parent binding is read from the stored run and the parent's persisted identity; a failed read
 *    is thrown (retried); a definite missing identity or owner of an owner-bound tree refuses for good, with no child host
 *    reached; a spawned create names its parent and its binding, or is refused (INVALID_REQUEST) before anything is written.
 *
 * Only the provider's HTTP edge is faked (the real Decision adapter over an injected fetch, shaped like the recorded
 * provider responses in decide-fixtures.mjs, error statuses included); the runtime's own registration, pinning and
 * refusal code run unchanged.
 *
 * Run: node --test test/unit/workflow-identity-steps.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import { createWorkflow } from "../../dist/workflow/service.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import {
    registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, resetIdentityRegistryForTests,
    sealIdentityRegistry,
} from "../../dist/identity-registry.js";
import { fakeDecideHost, INSTANCE, SPARE_INSTANCE, QUALIFIED, SPARE, CHOICE, SYNTHETIC } from "../helpers/decide-fixtures.mjs";

const SESSION = "wf-1";
const ALICE = { provider: "test", subject: "alice" };

/** { default, user (owner-bound, private), reader (a third registered identity) }, sealed now; no identity model rows. */
function registry(t) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: () => true } });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    t.after(resetIdentityRegistryForTests);
}

/** Two shared provider incarnations, each with its own spy on the real adapter's decide(). */
function twoProviders(state = {}) {
    const fake = fakeDecideHost(state);
    const calls = { [INSTANCE]: 0, [SPARE_INSTANCE]: 0 };
    const providerFor = async (model, instanceId, updatedAt) => {
        const provider = await fake.host.providerFor(model, instanceId, updatedAt);
        if (!provider) return null;
        return { ...provider, validate: provider.validate?.bind(provider), decide: async (...args) => { calls[instanceId] += 1; return provider.decide(...args); } };
    };
    return { fake, calls, host: { ...fake.host, providerFor } };
}

const YAML = `apiVersion: pilotswarm.dev/v1\nkind: Workflow\nmetadata: { name: p, version: "1.0.0" }\ninitial: d\nstates:\n`
    + `  d: { type: decision, input: "\${input}", question: ${JSON.stringify(CHOICE)}, transition: { next: { engineering: done, billing: done, support: done, failure: done } } }\n`
    + "  done: { type: terminal, outcome: succeeded }\n";

const AS = {
    user: { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: "root-1", identity: "user", binding: "owner-token-broker" },
    default: { mode: "default", provider: null, subject: null, rootSessionId: SESSION, identity: "default", binding: "ambient" },
    reader: { mode: "default", provider: null, subject: null, rootSessionId: SESSION, identity: "reader", binding: "ambient" },
};
const pin = (model, instanceId) => ({ providerInstanceId: instanceId, providerName: model.slice(0, model.indexOf(":")), providerTypeId: "foundry-type", modelQualified: model });

/** runDecision as a worker registers it, for one admitted Decision of a run of `identity` pinned to `model` on `instanceId`. */
function decisionNode(host, { identity, model, instanceId }) {
    const compiled = compileWorkflow(YAML);
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    const run = {
        runId: "run-1", workflowSessionId: SESSION, revision: 1, irSha256: compiled.irSha256, mode: "live",
        agentModels: JSON.stringify({ d: { model } }), decisionProviderBindings: JSON.stringify({ d: pin(model, instanceId) }),
        identity: AS[identity].identity, identityProvider: AS[identity].provider, identitySubject: AS[identity].subject,
    };
    let attempt = 0;
    const store = {
        readNodeExecution: async () => ({ runId: "run-1", nodeExecutionId: "nx-1", nodeId: "d", state: "pending", input: { ticket: "Charged twice" } }),
        readRun: async () => run,
        readRevisionIr: async () => compiled.ir,
        enterScript: async (_id, admitted) => { attempt += 1; admitted(attempt); return { entered: true }; },
        isNodePending: async () => true,
    };
    const activities = new Map();
    registerWorkflow({ registerOrchestrationVersioned() {}, registerActivity: (name, fn) => activities.set(name, fn) }, {
        store, decisionNodes: host, livenessIntervalMs: 60_000,
        catalog: { getSession: async () => null, getSessionEvents: async () => [], getSessionIdentity: async () => AS[identity] },
    });
    const actx = { isCancelled: () => false, traceWarn: () => {}, traceInfo: () => {}, traceError: () => {}, traceDebug: () => {} };
    return () => activities.get(WORKFLOW_ACTIVITIES.runDecision)(actx, { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "c-1" });
}
const envelope = (result) => JSON.parse(result.result.valueText);

// ── U3 (item 17: a logical identity does not change which Decision models or providers can be used) ─────

const IDENTITIES = ["default", "user", "reader"];

test("U3 parity: default, As Me and a third registered identity get the same Decision answer from the same pinned model and provider instance, one call each", async (t) => {
    registry(t);
    const answers = {};
    for (const identity of IDENTITIES) {
        const p = twoProviders();
        const result = await decisionNode(p.host, { identity, model: QUALIFIED, instanceId: INSTANCE })();
        assert.equal(result.result.resultKind, "business", `${identity}: ${JSON.stringify(result)}`);
        answers[identity] = { outcome: result.result.outcome, value: JSON.parse(result.result.valueText) };
        assert.deepEqual(p.calls, { [INSTANCE]: 1, [SPARE_INSTANCE]: 0 }, identity);
    }
    assert.deepEqual(answers.user, answers.default);
    assert.deepEqual(answers.reader, answers.default);
});

test("U3 parity under simulated redelivery (the same activity delivered again in this process, not a restart): every identity calls the same pinned instance again, never the other", async (t) => {
    registry(t);
    for (const identity of IDENTITIES) {
        const p = twoProviders({ status: 503 });
        const deliver = decisionNode(p.host, { identity, model: SPARE, instanceId: SPARE_INSTANCE });
        const first = await deliver();
        assert.notEqual(first.result.resultKind, "business", identity);
        const second = await deliver();
        assert.notEqual(second.result.resultKind, "business", identity);
        assert.deepEqual(p.calls, { [INSTANCE]: 0, [SPARE_INSTANCE]: 2 }, `${identity}: the pinned instance, once per delivery`);
    }
});

test("U3 a provider failure on the pinned provider is a failure for every identity: the other provider is never tried and nothing is substituted", async (t) => {
    registry(t);
    for (const identity of IDENTITIES) {
        for (const status of [401, 429, 500]) {
            const p = twoProviders({ status, body: { error: { message: "upstream" } } });
            const result = await decisionNode(p.host, { identity, model: SPARE, instanceId: SPARE_INSTANCE })();
            assert.equal(result.result.resultKind, "runtime_error", `${identity} ${status}: ${JSON.stringify(result)}`);
            assert.deepEqual(p.calls, { [INSTANCE]: 0, [SPARE_INSTANCE]: 1 }, `${identity} ${status}`);
        }
    }
});

test("U3 a provider incarnation replaced after Start refuses with no call for every identity (the saved instance is rechecked exactly, no repin)", async (t) => {
    registry(t);
    for (const identity of IDENTITIES) {
        const p = twoProviders();
        // The run pinned another incarnation than the one the store admits now.
        const result = await decisionNode(p.host, { identity, model: SPARE, instanceId: "00000000-0000-4000-8000-0000000000ff" })();
        assert.equal(result.result.outcome, "unavailable", identity);
        assert.deepEqual(p.calls, { [INSTANCE]: 0, [SPARE_INSTANCE]: 0 }, identity);
        assert.equal(p.fake.claims.size, 0, `${identity}: nothing is claimed in the ledger`);
    }
});

test("U3 Start parity: every identity pins the same shared model and provider for an explicit model and for the omitted (cluster default) model; an unknown model starts nothing for any identity", async (t) => {
    registry(t);
    const untouched = (what) => new Proxy({}, { get: (_t, name) => { throw new Error(`${what}.${String(name)} was used`); } });
    const resolved = [];
    const host = (parentIdentity) => ({
        catalog: { getSession: async () => null, getSessionCreationConfig: async () => null, getSessionIdentity: async () => parentIdentity,
            createWorkflowSession: async () => { throw new Error("createWorkflowSession was reached"); } },
        store: new Proxy({ readDefinition: async () => null }, { get: (target, name) => (name in target ? target[name] : untouched("store")[name]) }),
        duroxideClient: untouched("duroxide"),
        decisionCapability: async () => ({ available: true, defaultModel: QUALIFIED, models: [QUALIFIED, SPARE, "ghost:model-1"], reason: null }),
        resolveDecisionProviderBindings: async (models) => {
            resolved.push(models);
            return Object.fromEntries(models.map((m) => [m, m === "ghost:model-1" ? null : pin(m, m === SPARE ? SPARE_INSTANCE : INSTANCE)]));
        },
        checkAgentModel: async () => null,
    });
    const start = (identity, agentModels) => createWorkflow(host(AS[identity]), { workflowSessionId: "w-new", parentSessionId: "root-1", yaml: YAML,
        actor: { kind: "system", name: "t" }, operationId: "op", publish: true, start: { inputs: {}, ...(agentModels ? { agentModels } : {}) } })
        .then(() => null, (e) => e);
    const seen = {};
    for (const identity of IDENTITIES) {
        seen[identity] = [];
        for (const agentModels of [undefined, { d: { model: QUALIFIED } }, { d: { model: SPARE } }]) {
            resolved.length = 0;
            const error = await start(identity, agentModels);
            // Past the pin, at the claim: nothing above it refused.
            assert.equal(error?.message, "createWorkflowSession was reached", `${identity} ${JSON.stringify(agentModels)}: ${error?.code} ${error?.message}`);
            seen[identity].push(resolved.flat());
        }
        const unknown = await start(identity, { d: { model: "ghost:model-1" } });
        assert.equal(unknown?.code, "WORKFLOW_DECISION_MODEL_UNAVAILABLE", `${identity}: ${unknown?.message}`);
        assert.match(unknown.message, /could not be pinned/);
    }
    assert.deepEqual(seen.default, [[QUALIFIED], [QUALIFIED], [SPARE]], "the omitted model is the cluster default");
    assert.deepEqual(seen.user, seen.default);
    assert.deepEqual(seen.reader, seen.default);
});

// ── U5 ────────────────────────────────────────────────────────────

const SPAWN_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: launcher, version: "1.0.0" }
initial: launch
states:
  launch:
    type: spawn
    definition: child-flow
    transition: { next: { started: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

/** The spawnChild activity over a fake store holding one admitted spawn of a run in `catalog`'s tree. */
async function spawnEffect(catalog) {
    const compiled = compileWorkflow(SPAWN_YAML);
    const run = { runId: "run-1", workflowSessionId: SESSION, mode: "live", revision: 1, yamlSha256: compiled.yamlSha256, irSha256: compiled.irSha256,
        inputs: {}, controllerInstanceId: "c-1", status: "running", agentModels: null, identity: "user", identityProvider: ALICE.provider,
        identitySubject: ALICE.subject };
    const executed = { nodeExecutionId: "nx-1", runId: "run-1", scopeId: "root", nodeId: "launch", ordinal: 1, state: "pending", input: {} };
    const reached = [];
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store: { readRun: async () => run, readRevisionIr: async () => compiled.ir, readNodeExecution: async () => executed },
        catalog: { getSessionEvents: async () => [], getSessionCreationConfig: async () => null, ...catalog },
        enabled: () => true, resolveToolBinding: async () => null, openToolExecutor: async () => { throw new Error("no tools"); },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
        spawnChildHost: async () => { reached.push("spawnChildHost"); throw new Error("spawnChildHost was reached"); },
    });
    const actx = { getClient: () => ({}), isCancelled: () => false, traceInfo: () => {}, traceWarn: () => {} };
    let value = null;
    let error = null;
    try { value = await activities.get(WORKFLOW_ACTIVITIES.spawnChild)(actx, { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "c-1" }); }
    catch (e) { error = e; }
    return { value, error, reached };
}

test("U5 spawn: a missing parent identity, or an owner-bound parent whose owner cannot be read, refuses for good before any child host; a failed read is retried, never a root", async (t) => {
    registry(t);
    const rows = { [SESSION]: { sessionKind: "workflow", parentSessionId: "root-1", owner: ALICE }, "root-1": { sessionKind: "agent", parentSessionId: null, owner: ALICE } };
    // A read that fails is retried (the activity throws), and reaches nothing.
    const failed = await spawnEffect({ getSession: async (id) => rows[id] ?? null, getSessionIdentity: async () => { throw new Error("read failed"); } });
    assert.equal(failed.error?.message, "read failed", "a failed identity read is thrown as is (the activity is retried), never answered as a root");
    assert.equal(failed.value, null);
    assert.deepEqual(failed.reached, []);
    // The owner read, as pg fails: a dropped connection is a read that failed, thrown (the activity is retried) with nothing
    // reached. Only a definite answer, no identity row or no owner in the lineage (below), refuses for good.
    const transient = await spawnEffect({ getSession: async () => { throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" }); },
        getSessionIdentity: async () => AS.user });
    assert.equal(transient.value, null, "a transient read is never answered with a result");
    assert.equal(transient.error?.code, "ECONNRESET", "the transient error is thrown, so the activity is retried");
    assert.deepEqual(transient.reached, []);
    const cases = [
        ["identity lookup finds none", { getSession: async (id) => rows[id] ?? null, getSessionIdentity: async () => null }],
        ["owner-bound parent with no owner in its lineage", {
            getSession: async (id) => ({ ...rows[id], owner: null }), getSessionIdentity: async () => AS.user }],
    ];
    for (const [label, catalog] of cases) {
        const { value, error, reached } = await spawnEffect(catalog);
        assert.equal(error, null, `${label}: thrown (would be retried) ${error?.stack}`);
        assert.deepEqual(reached, [], `${label}: reached ${reached.join(", ")}`);
        assert.equal(value?.kind, "result", label);
        assert.equal(value.result.outcome, "unavailable", label);
        assert.equal(envelope(value).details?.code, "IDENTITY_LOOKUP_UNAVAILABLE", label);
    }
});

test("U5 a spawned create names its parent and its parent's binding, or nothing is written (INVALID_REQUEST)", async () => {
    const untouched = (what) => new Proxy({}, { get: (_t, name) => { throw new Error(`${what}.${String(name)} was used`); } });
    const host = { catalog: untouched("catalog"), store: untouched("store"), duroxideClient: untouched("duroxide") };
    const binding = { runId: "run-1", identity: "user", identityMode: "user", identityProvider: "test", identitySubject: "alice", identityBinding: "owner-token-broker", rootSessionId: "root-1", owner: ALICE };
    for (const request of [
        { parentSessionId: null, spawnBinding: binding },
        { parentSessionId: undefined, spawnBinding: binding },
        { parentSessionId: "", spawnBinding: binding },
        { parentSessionId: SESSION },
        { parentSessionId: SESSION, spawnBinding: null },
    ]) {
        const error = await createWorkflow(host, { workflowSessionId: "child-1", yaml: SPAWN_YAML, actor: { kind: "system", name: "t" },
            operationId: "spawn:nx-1", spawn: { nodeExecutionId: "nx-1" }, ...request }).then(() => null, (e) => e);
        assert.equal(error?.code, "INVALID_REQUEST", `${JSON.stringify(request)}: ${error?.message}`);
    }
});
