/**
 * PILOTSWARM_WORKFLOW_STEP_KINDS is one list of the Workflow step kinds the deployment runs, the same for every identity
 * (owner decision STEP-KINDS-IDENTITY: no per-identity step-kind seam). Unset, every kind runs. Set, a definition with a
 * kind the list does not name is refused at save, test and Start (WORKFLOW_STEP_KIND_NOT_ALLOWED, naming the kind and
 * the setting), and each step is checked again before it starts, so an older definition cannot bypass it. A malformed
 * value, or a retired mode name (managed, user), stops startup (WORKFLOW_STEP_KINDS_INVALID). Whether a Run-as-me tree
 * runs Workflows at all is its identity's declared policy.features.workflows: off, no governed step of such a tree runs,
 * whatever its kind.
 *
 * Run: node --test test/unit/workflow-step-kind-policy.test.mjs
 */
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import * as sdk from "../../dist/index.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { createWorkflow, applyWorkflowUpdate } from "../../dist/workflow/service.js";
import { workflowDefinitionFromTool } from "../../dist/workflow/definition-tool.js";
import { validateWorkflowYaml } from "../../dist/workflow/validation.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import { resolveWorkflowStepKindPolicy } from "../../dist/worker.js";
import { workflowStepKindAllowed } from "../../dist/workflow/step-kind-policy.js";
import { identityRegistry } from "../../dist/identity-registry.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

// These suites run Run-as-me (mode user) sessions: the deployment registers user (declaring no features).
useRunAsMeRegistry(true, {});
afterEach(() => useRunAsMeRegistry(true, {}));

const CODE = "WORKFLOW_STEP_KIND_NOT_ALLOWED";
const SETTING = "PILOTSWARM_WORKFLOW_STEP_KINDS";
const AGENT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: asker, version: "1.0.0" }
initial: ask
states:
  ask: { type: agent, invoke: { prompt: "Say done." }, timeoutSeconds: 60, transition: { next: { done: finish, failure: failed } } }
  finish: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;
const SCRIPT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: poller, version: "1.0.0" }
initial: poll
states:
  poll: { type: script, runtime: node, source: "await setResult('done', {});", timeoutSeconds: 30, transition: { next: { done: finish } } }
  finish: { type: terminal, outcome: succeeded }
`;
const DECISION_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: router, version: "1.0.0" }
initial: route
states:
  route:
    type: decision
    input: "\${input}"
    question: { type: choice, instructions: Which team?, criteria: { a: first, b: second } }
    confidence: { minimumProbability: 0.8 }
    transition: { next: { a: done, b: done, uncertain: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;
const SPAWN_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: launcher, version: "1.0.0" }
initial: launch
states:
  launch:
    type: spawn
    definition: child-flow
    transition: { next: { started: done, budget_exceeded: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

const ACTOR = { kind: "system", name: "step-kind-test" };
// An example deployment list: scripts only, for every identity.
const SCRIPTS_ONLY = "default=script";

const untouchable = what => new Proxy({}, { get: (_target, name) => { throw new Error(`${what}.${String(name)} was used`); } });
/** The stored identity of a `mode` session: the identity that mode stood for, with its built-in provider pin. */
const PIN = { default: "ambient", user: "owner-token-broker" };
const storedIdentity = mode => ({ mode, identity: mode, binding: PIN[mode] });
/** A catalog that answers only the identity read, with `mode` for every session. */
const identityCatalog = mode => new Proxy({ getSessionIdentity: async () => (mode ? storedIdentity(mode) : null) },
    { get: (target, name) => { if (name in target) return target[name]; throw new Error(`catalog.${String(name)} was used`); } });
async function refusal(promise) {
    try { await promise; } catch (error) { return error; }
    return null;
}
const parse = text => sdk.parseWorkflowStepKindPolicy(text);

// What the Run-as-me "user" identity declares: no Workflows, or nothing (Workflows on, the default).
const USER_OFF = Object.freeze({ workflows: false });
const USER_ON = Object.freeze({});
const FEATURE_SETTING = "the identity's policy.features.workflows";
/** The deployment's policy for `text`, with the "user" identity registered declaring `features` (from now on). */
const policyOf = (text, features = USER_ON) => {
    useRunAsMeRegistry(true, Object.keys(features).length ? { userFeatures: features } : {});
    return sdk.workflowStepKindsOptionFromEnv(text === undefined ? {} : { [SETTING]: text }).workflowStepKinds;
};

test("parse: unset is no policy; default= is one list for every identity; the SDK exports the setting", () => {
    assert.equal(sdk.WORKFLOW_STEP_KINDS_VARIABLE, SETTING);
    assert.equal(sdk.WORKFLOW_STEP_KIND_NOT_ALLOWED, CODE);
    assert.deepEqual([...sdk.WORKFLOW_STEP_KIND_MODES], ["default"]);
    for (const unset of [undefined, null]) assert.equal(parse(unset), null, JSON.stringify(unset));
    assert.deepEqual([...parse(" default = agent , script ; ").kinds].sort(), ["agent", "script"]);
    assert.deepEqual([...parse("default=").kinds], [], "an empty list runs none");
    assert.ok(policyOf("default=agent,script").kinds.has("agent"));
    assert.equal(policyOf(undefined).kinds, null, "unset: every kind");
});

test("parse: a malformed value or a retired mode name is refused with WORKFLOW_STEP_KINDS_INVALID, never read as no policy", () => {
    for (const bad of ["user", "user=script", "user=", "managed=agent", "default=script;user=script", "default=script;default=agent",
        "robot=script", "default=script,teleport", "=agent", "default=agent;;default=agent"]) {
        assert.throws(() => parse(bad), error => error.code === "WORKFLOW_STEP_KINDS_INVALID" && error.message.includes(SETTING), bad);
        assert.throws(() => sdk.workflowStepKindsOptionFromEnv({ [SETTING]: bad }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID", bad);
        // The worker resolves it at start: a malformed value stops it.
        assert.throws(() => resolveWorkflowStepKindPolicy(undefined, { [SETTING]: bad }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID", bad);
    }
    assert.throws(() => parse("user=script"), error => /retired/.test(error.message) && /every identity/.test(error.message));
    // An explicit option wins over the variable.
    assert.equal(resolveWorkflowStepKindPolicy(null, { [SETTING]: "default=script" }).kinds, null);
    assert.throws(() => resolveWorkflowStepKindPolicy("  ", { [SETTING]: "default=agent" }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID");
    assert.ok(resolveWorkflowStepKindPolicy(undefined, { [SETTING]: "default=script" }).kinds.has("script"));
});

test("create: an agent step under default=script is refused the same way for a default and a Run-as-me session, before anything is written", async () => {
    const policy = policyOf(SCRIPTS_ONLY);
    const messages = [];
    for (const mode of ["default", "user"]) {
        const host = { catalog: identityCatalog(mode), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: policy };
        const error = await refusal(createWorkflow(host, { workflowSessionId: "w1", parentSessionId: "me", yaml: AGENT_YAML, actor: ACTOR, operationId: "op-1" }));
        assert.equal(error?.code, CODE, error?.message);
        assert.match(error.message, /agent steps are not allowed: the deployment's PILOTSWARM_WORKFLOW_STEP_KINDS does not allow them/);
        assert.match(error.message, /Nothing was saved\.$/);
        assert.deepEqual(error.details, { kind: "agent", states: ["ask"], setting: SETTING }, "no identity mode in the refusal");
        messages.push(error.message);
        // A script step in the same session goes on (to a store that throws its own error).
        const scripts = await refusal(createWorkflow(host, { workflowSessionId: "w1", parentSessionId: "me", yaml: SCRIPT_YAML, actor: ACTOR, operationId: "op-2" }));
        assert.match(String(scripts?.message), /was used$/);
        // The same in workflow_definition save.
        const never = async () => { throw new Error("binding must not be reached"); };
        const saved = JSON.parse(await workflowDefinitionFromTool({ operation: "save", name: "asker", yaml: AGENT_YAML },
            { callerSessionId: "me", host, toolCallId: "call-1", owner: null, binding: never }));
        assert.equal(saved.error?.code, CODE, JSON.stringify(saved));
    }
    assert.equal(messages[0], messages[1], "the same outcome for every identity");
});

test("create: with no list, a Run-as-me session saves decision and spawn steps; Workflows off as you refuses every kind there, and only there", async () => {
    for (const [yaml, kind] of [[DECISION_YAML, "decision"], [SPAWN_YAML, "spawn"], [AGENT_YAML, "agent"]]) {
        const on = { catalog: identityCatalog("user"), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: policyOf(undefined) };
        const allowed = await refusal(createWorkflow(on, { workflowSessionId: "w1", parentSessionId: "me", yaml, actor: ACTOR, operationId: `op-${kind}` }));
        assert.notEqual(allowed?.code, CODE, `${kind}: ${allowed?.message}`);
        const off = { ...on, stepKinds: policyOf(undefined, USER_OFF) };
        const refused = await refusal(createWorkflow(off, { workflowSessionId: "w1", parentSessionId: "me", yaml, actor: ACTOR, operationId: `op-${kind}` }));
        assert.equal(refused?.code, CODE, kind);
        assert.equal(refused.details.setting, FEATURE_SETTING);
        const regular = { ...off, catalog: identityCatalog("default") };
        assert.notEqual((await refusal(createWorkflow(regular, { workflowSessionId: "w1", parentSessionId: "p", yaml, actor: ACTOR, operationId: `op-${kind}` })))?.code, CODE,
            `${kind}: Workflows off as you does not touch regular sessions`);
    }
});

test("regular sessions and an unset policy are not affected", async () => {
    for (const host of [
        { catalog: identityCatalog("default"), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: policyOf("default=agent,script,decision,spawn") },
        { catalog: identityCatalog("user"), store: untouchable("store"), duroxideClient: untouchable("duroxide") },
        { catalog: identityCatalog("user"), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: null },
    ]) {
        const error = await refusal(createWorkflow(host, { workflowSessionId: "w1", parentSessionId: "p", yaml: AGENT_YAML, actor: ACTOR, operationId: "op-3" }));
        assert.notEqual(error?.code, CODE, error?.message);
        assert.match(String(error?.message), /was used$/);
    }
});

test("Start and replace: a stored definition with an agent step is refused under default=script, for any identity", async () => {
    const compiled = compileWorkflow(AGENT_YAML);
    const store = {
        readRevision: async () => ({ revision: 1, valid: true, irSha256: compiled.irSha256, yamlSha256: compiled.yamlSha256 }),
        readRevisionIr: async () => compiled.ir,
        readDefinition: async () => ({ state: "published", publishedRevision: 1, publishedIrSha256: compiled.irSha256, parentSessionId: "me" }),
        readOperationReceipt: async () => null,
        startLive: async () => { throw new Error("startLive was reached"); },
        replaceDraft: async () => { throw new Error("replaceDraft was reached"); },
    };
    for (const mode of ["default", "user"]) {
        const host = { catalog: identityCatalog(mode), store, duroxideClient: untouchable("duroxide"), stepKinds: policyOf(SCRIPTS_ONLY) };
        const started = await refusal(applyWorkflowUpdate(host, "w1", { operation: "start", definitionHash: "h", inputs: {} }, { actor: ACTOR, operationId: "op-4" }));
        assert.equal(started?.code, CODE, started?.message);
        assert.match(started.message, /Nothing was started\.$/);
        const replaced = await refusal(applyWorkflowUpdate(host, "w1", { operation: "replace_definition", yaml: AGENT_YAML, expectedRevision: 1 },
            { actor: ACTOR, operationId: "op-5" }));
        assert.equal(replaced?.code, CODE, replaced?.message);
    }
});

test("validate: a kind the list does not name is an error, whoever validates", async () => {
    const policy = policyOf(SCRIPTS_ONLY);
    const result = await validateWorkflowYaml(AGENT_YAML, { stepKinds: { policy } });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(item => item.code === CODE), JSON.stringify(result.errors));
    const allowed = await validateWorkflowYaml(SCRIPT_YAML, { stepKinds: { policy } });
    assert.ok(![...allowed.errors, ...allowed.warnings].some(item => item.code === CODE));
});

/** The enter activity over a fake store holding one live run of `yaml` in a session of `mode`; returns what enterNode got. */
async function enterFirstState(yaml, mode, stepKinds) {
    const compiled = compileWorkflow(yaml);
    const run = {
        runId: "run-1", workflowSessionId: "w1", mode: "live", revision: 1, yamlSha256: compiled.yamlSha256, irSha256: compiled.irSha256,
        inputs: {}, controllerInstanceId: "ctl-1", startOperationId: "op", status: "running", testAgentMode: null, terminalNodeId: null,
        terminalOutcome: null, terminalOutput: null, terminalError: null, createdAt: new Date(), updatedAt: new Date(), finishedAt: null,
        kv: {}, kvRevision: 0, pausedFrom: null, controllerVersion: null, stop: null, virtualNow: null, testScenario: null, deadlineAt: null,
        testAgentPins: null, rerunResume: null, rerunResumedAt: null,
    };
    let entered = null;
    const store = new Proxy({
        readRun: async () => run,
        readRevisionIr: async () => compiled.ir,
        readNodeExecution: async () => null,
        readKv: async () => ({}),
        latestStateOutputs: async () => ({}),
        enterNode: async (request) => { entered = request; throw new Error("enterNode reached"); },
    }, { get: (target, name) => { if (name in target) return target[name]; throw new Error(`store.${String(name)} was used`); } });
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store, catalog: { getSession: async () => null, getSessionEvents: async () => [], getSessionIdentity: async () => storedIdentity(mode) },
        enabled: () => true, ...(stepKinds !== undefined ? { stepKinds: () => stepKinds } : {}),
        resolveToolBinding: async () => null, openToolExecutor: async () => { throw new Error("no tools"); },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
    });
    const error = await refusal(activities.get(WORKFLOW_ACTIVITIES.enter)({ getClient: () => null, traceInfo: () => {} },
        { runId: "run-1", scopeId: "root", nodeId: compiled.ir.initial, ordinal: 1, predecessorId: null, arrivalRoute: null }));
    return { entered, error };
}
const refusedAtRun = entered => {
    if (!entered?.immediate) return null;
    const envelope = JSON.parse(entered.immediate.valueText);
    return envelope.details?.code === CODE ? { outcome: entered.immediate.outcome, ...envelope } : null;
};

test("run time: an agent step under default=script is refused before it starts, the same for a default and a Run-as-me session", async () => {
    for (const mode of ["default", "user"]) {
        const { entered, error } = await enterFirstState(AGENT_YAML, mode, policyOf(SCRIPTS_ONLY));
        assert.equal(error?.message, "enterNode reached", error?.stack);
        const refused = refusedAtRun(entered);
        assert.ok(refused, JSON.stringify(entered?.immediate));
        assert.equal(refused.outcome, "unavailable");
        assert.equal(entered.immediate.resultKind, "runtime_error");
        assert.match(refused.message, /agent steps are not allowed: the deployment's PILOTSWARM_WORKFLOW_STEP_KINDS/);
        assert.deepEqual({ kind: refused.details.kind, state: refused.details.state, setting: refused.details.setting, mode: refused.details.mode },
            { kind: "agent", state: "ask", setting: SETTING, mode: undefined });
        assert.equal(entered.agent ?? null, null);
    }
});

test("run time: regular and Run-as-me sessions with every kind allowed, and an unset policy, are not refused", async () => {
    for (const [yaml, mode, policy] of [
        [AGENT_YAML, "default", policyOf("default=agent,script,decision,spawn")],
        [AGENT_YAML, "user", policyOf("default=agent,script,decision,spawn")],
        [SCRIPT_YAML, "user", policyOf(SCRIPTS_ONLY)],
        [AGENT_YAML, "user", undefined],
        [AGENT_YAML, "user", null],
    ]) {
        const { entered, error } = await enterFirstState(yaml, mode, policy);
        // It goes on to its admission (an agent state first reads its definition's pins: a store read the fake does not answer).
        assert.match(String(error?.message), /^(enterNode reached|store\.readDefinition was used)$/, error?.stack);
        assert.equal(refusedAtRun(entered), null, `${mode} ${String(policy)}`);
    }
});

test("parse: a blank or whitespace value is refused (WORKFLOW_STEP_KINDS_INVALID); only an unset variable means no policy", () => {
    for (const blank of ["", " ", "\t", " \n "]) {
        assert.throws(() => parse(blank), error => error.code === "WORKFLOW_STEP_KINDS_INVALID" && error.message.includes(SETTING), JSON.stringify(blank));
        assert.throws(() => sdk.workflowStepKindsOptionFromEnv({ [SETTING]: blank }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID");
        assert.throws(() => resolveWorkflowStepKindPolicy(undefined, { [SETTING]: blank }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID");
    }
});

test("parse: an unset variable runs every kind for every identity; Workflows off as you is the only identity-specific switch", () => {
    for (const env of [{}, { OTHER: "x" }]) {
        for (const [features, workflows] of [[USER_OFF, false], [USER_ON, true]]) {
            useRunAsMeRegistry(true, Object.keys(features).length ? { userFeatures: features } : {});
            const policy = sdk.workflowStepKindsOptionFromEnv(env).workflowStepKinds;
            assert.equal("userSessionWorkflows" in policy, false, "no deployment-wide Workflows switch in the policy");
            assert.equal(identityRegistry().get("user").features.workflows, workflows, "the identity's declaration decides");
            for (const kind of ["agent", "script", "decision", "spawn"]) assert.equal(workflowStepKindAllowed(policy, kind), true, kind);
        }
    }
    const scripts = policyOf(SCRIPTS_ONLY);
    for (const kind of ["agent", "decision", "spawn"]) assert.equal(workflowStepKindAllowed(scripts, kind), false, kind);
    assert.equal(workflowStepKindAllowed(scripts, "script"), true);
});

/**
 * An effect activity for the first state of `yaml`, whose admission was committed earlier (under an older policy, before a
 * restart): the node execution is pending. Every effect host and store write throws, except completeNode, which is recorded.
 */
async function runAdmittedEffect(yaml, activity, mode, stepKinds, beginAction = "spawn") {
    const compiled = compileWorkflow(yaml);
    const nodeId = compiled.ir.initial;
    const run = {
        runId: "run-1", workflowSessionId: "w1", mode: "live", revision: 1, yamlSha256: compiled.yamlSha256, irSha256: compiled.irSha256,
        inputs: {}, controllerInstanceId: "ctl-1", status: "running", kv: {}, kvRevision: 0, controllerVersion: null, stop: null,
        deadlineAt: null, agentModels: null, rerunResume: null, rerunResumedAt: null, testAgentMode: null,
    };
    const executed = { nodeExecutionId: "nx-1", runId: "run-1", scopeId: "root", nodeId, ordinal: 1, state: "pending", input: {}, deadlineAt: null };
    const reached = [];
    const completed = [];
    const ended = [];
    const store = new Proxy({
        readRun: async () => run,
        readRevisionIr: async () => compiled.ir,
        readNodeExecution: async () => executed,
        beginAgentSpawn: async () => ({ action: beginAction, node: executed,
            invocation: { runId: "run-1", childSessionId: "child-1", controllingSessionId: "w1", spawnAttempts: beginAction === "spawn" ? 0 : 1,
                spawnedAt: beginAction === "spawned" ? new Date() : null, deadlineAt: new Date(Date.now() + 60_000), task: {} } }),
        completeNode: async (id, result) => { completed.push({ id, result }); return { won: true }; },
    }, { get: (target, name) => { if (name in target) return target[name]; return () => { reached.push(`store.${String(name)}`); throw new Error(`store.${String(name)} was used`); }; } });
    const effectHost = what => new Proxy({}, { get: (_t, name) => () => { reached.push(`${what}.${String(name)}`); throw new Error(`${what}.${String(name)} was reached`); } });
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store, catalog: { getSession: async () => { reached.push("catalog.getSession"); return null; }, getSessionEvents: async () => [],
            getSessionCreationConfig: async () => { reached.push("catalog.getSessionCreationConfig"); return null; },
            getSessionIdentity: async () => storedIdentity(mode) },
        enabled: () => true, ...(stepKinds !== undefined ? { stepKinds: () => stepKinds } : {}),
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); return null; },
        openToolExecutor: async () => { reached.push("openToolExecutor"); throw new Error("no tools"); },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
        decisionNodes: effectHost("decisionNodes"), agentNodes: effectHost("agentNodes"),
        spawnChildHost: async () => { reached.push("spawnChildHost"); return effectHost("spawnHost"); },
    });
    const client = new Proxy({}, { get: (_t, name) => (...args) => { ended.push(String(name)); return name === "getStatus" ? { customStatus: null, status: "NotFound" } : undefined; } });
    const actx = { getClient: () => client, isCancelled: () => false, traceInfo: () => {}, traceWarn: () => {} };
    let value = null;
    const error = await refusal((async () => { value = await activities.get(WORKFLOW_ACTIVITIES[activity])(actx,
        { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "ctl-1" }); })());
    return { value, error, reached, completed, ended };
}
const refusalEnvelope = result => {
    if (!result) return null;
    const envelope = JSON.parse(result.valueText);
    return envelope.details?.code === CODE ? { outcome: result.outcome, winner: result.winner, ...envelope } : null;
};

test("admitted agent, decision and spawn steps are refused under default=script for a default and a Run-as-me session, and never reach their effect handlers", async () => {
    const policy = policyOf(SCRIPTS_ONLY);
    for (const mode of ["default", "user"]) {
        for (const [yaml, activity, kind] of [[DECISION_YAML, "runDecision", "decision"], [SPAWN_YAML, "spawnChild", "spawn"]]) {
            const { value, error, reached } = await runAdmittedEffect(yaml, activity, mode, policy);
            assert.equal(error, null, `${mode} ${activity}: ${error?.stack}`);
            assert.deepEqual(reached, [], `${mode} ${activity} reached ${reached.join(", ")}`);
            assert.equal(value?.kind, "result", JSON.stringify(value));
            const refused = refusalEnvelope(value.result);
            assert.ok(refused, `${activity}: ${JSON.stringify(value.result)}`);
            assert.equal(refused.outcome, "unavailable");
            assert.equal(refused.details.kind, kind);
            assert.equal(refused.details.setting, SETTING);
        }
        for (const action of ["spawn", "spawned"]) {
            const { value, error, reached, completed } = await runAdmittedEffect(AGENT_YAML, "spawnAgent", mode, policy, action);
            assert.equal(error, null, `spawnAgent/${action}: ${error?.stack}`);
            assert.deepEqual(reached, [], `spawnAgent/${action} reached ${reached.join(", ")}`);
            assert.deepEqual(value, { wake: true });
            assert.equal(completed.length, 1);
            const refused = refusalEnvelope(completed[0].result);
            assert.ok(refused, JSON.stringify(completed[0].result));
            assert.equal(refused.details.kind, "agent");
            assert.equal(refused.winner, "controller");
        }
    }
});

test("Run-as-me decision and spawn steps reach their effect with no list (owner decision STEP-KINDS-IDENTITY); Workflows off as you refuses them", async () => {
    for (const [yaml, activity] of [[DECISION_YAML, "runDecision"], [SPAWN_YAML, "spawnChild"]]) {
        for (const policy of [undefined, null, policyOf(undefined), policyOf("default=agent,script,decision,spawn")]) {
            const { reached } = await runAdmittedEffect(yaml, activity, "user", policy);
            assert.ok(reached.length > 0, `${activity} under ${JSON.stringify(policy)}: the effect was not reached`);
        }
        const off = await runAdmittedEffect(yaml, activity, "user", policyOf(undefined, USER_OFF));
        assert.deepEqual(off.reached, [], `${activity}: Workflows off as you reached ${off.reached.join(", ")}`);
        assert.equal(refusalEnvelope(off.value.result)?.details.setting, FEATURE_SETTING);
        const regular = await runAdmittedEffect(yaml, activity, "default", policyOf(undefined, USER_OFF));
        assert.ok(regular.reached.length > 0, `${activity}: Workflows off as you does not touch regular sessions`);
    }
});

test("an admitted agent step a list allows, or with no list, goes on to its effect for every identity", async () => {
    for (const [mode, policy] of [["default", policyOf("default=agent")], ["user", policyOf("default=agent")], ["user", undefined], ["user", null]]) {
        const spawned = await runAdmittedEffect(AGENT_YAML, "spawnAgent", mode, policy);
        // Past the step-kind gate the agent effect goes on to its next step, the session check (this fake store has none):
        // that exact error and nothing else, and no refusal recorded.
        assert.deepEqual(spawned.reached, ["store.isSessionDeleted"], `${mode} ${JSON.stringify(policy)}: reached ${spawned.reached.join(", ")}`);
        assert.equal(spawned.error?.message, "store.isSessionDeleted was used", `${mode}: ${spawned.error?.stack}`);
        assert.deepEqual(spawned.completed, []);
    }
});

test("scripts: an admitted script step is refused after a restart under a list that no longer names scripts, for every identity", async () => {
    for (const mode of ["default", "user"]) {
        const refusedRun = await runAdmittedEffect(SCRIPT_YAML, "runScript", mode, policyOf("default=agent,decision,spawn"));
        assert.equal(refusedRun.error, null, refusedRun.error?.stack);
        assert.deepEqual(refusedRun.reached, [], `runScript reached ${refusedRun.reached.join(", ")}`);
        const refused = refusalEnvelope(refusedRun.value.result);
        assert.ok(refused, JSON.stringify(refusedRun.value.result));
        assert.deepEqual({ kind: refused.details.kind, setting: refused.details.setting }, { kind: "script", setting: SETTING });
        const allowed = await runAdmittedEffect(SCRIPT_YAML, "runScript", mode, policyOf("default=agent,script"));
        assert.equal(allowed.value?.kind === "result" && refusalEnvelope(allowed.value.result) !== null, false,
            `default=agent,script must not refuse a script: ${JSON.stringify(allowed.value)}`);
    }
});
