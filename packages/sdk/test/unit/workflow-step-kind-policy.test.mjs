/**
 * SI-28: PILOTSWARM_WORKFLOW_STEP_KINDS maps a session mode to the Workflow step kinds it may run. PilotSwarm holds no rule
 * of its own: unset, every kind runs in every mode. Set, a definition with a kind its session's mode may not run is refused
 * at save, test and Start (WORKFLOW_STEP_KIND_NOT_ALLOWED, naming the kind and the mode), and each step is checked again
 * before it starts, so an older definition cannot bypass it. A malformed value stops startup (WORKFLOW_STEP_KINDS_INVALID).
 *
 * Run: node --test test/unit/workflow-step-kind-policy.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "../../dist/index.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { createWorkflow, applyWorkflowUpdate } from "../../dist/workflow/service.js";
import { workflowDefinitionFromTool } from "../../dist/workflow/definition-tool.js";
import { validateWorkflowYaml } from "../../dist/workflow/validation.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import { resolveWorkflowStepKindPolicy } from "../../dist/worker.js";
import { workflowStepKindAllowed } from "../../dist/workflow/step-kind-policy.js";
import { parseUserSessionSettings } from "../../dist/user-session-settings.js";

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
const ACTOR = { kind: "system", name: "step-kind-test" };
// An example application policy (regular: every kind; Run-as-me: scripts only).
const POLICY_TEXT = "managed=agent,script,decision,spawn;user=script";

const untouchable = what => new Proxy({}, { get: (_target, name) => { throw new Error(`${what}.${String(name)} was used`); } });
/** A catalog that answers only the identity read, with `mode` for every session. */
const identityCatalog = mode => new Proxy({ getSessionIdentity: async () => (mode ? { mode } : null) },
    { get: (target, name) => { if (name in target) return target[name]; throw new Error(`catalog.${String(name)} was used`); } });
async function refusal(promise) {
    try { await promise; } catch (error) { return error; }
    return null;
}
const parse = text => sdk.parseWorkflowStepKindPolicy(text);

const USER_OFF = parseUserSessionSettings({ PILOTSWARM_USER_SESSION_WORKFLOWS: "false" });
const USER_SCRIPTS = parseUserSessionSettings({ PILOTSWARM_USER_SESSION_STEP_KINDS: "script" });

test("parse: unset is no regular-session policy; a valid value parses; the SDK exports the setting", () => {
    assert.equal(sdk.WORKFLOW_STEP_KINDS_VARIABLE, SETTING);
    assert.equal(sdk.WORKFLOW_STEP_KIND_NOT_ALLOWED, CODE);
    for (const unset of [undefined, null]) assert.equal(parse(unset), null, JSON.stringify(unset));
    // The deployment policy always carries the Run-as-me mode, from the user-session settings.
    const off = sdk.workflowStepKindsOptionFromEnv({}, USER_OFF).workflowStepKinds;
    assert.equal(off.modes.managed, undefined);
    assert.deepEqual([...off.modes.user], []);
    assert.deepEqual([...sdk.workflowStepKindsOptionFromEnv({}, USER_SCRIPTS).workflowStepKinds.modes.user], ["script"]);
    const policy = parse(" managed = agent , script ; user=script; ");
    assert.deepEqual([...policy.modes.managed].sort(), ["agent", "script"]);
    assert.deepEqual([...policy.modes.user], ["script"]);
    assert.deepEqual([...parse("user=").modes.user], []);
    assert.ok(sdk.workflowStepKindsOptionFromEnv({ [SETTING]: "managed=agent,script" }, USER_OFF).workflowStepKinds.modes.managed.has("agent"));
});

test("parse: a malformed value is refused with WORKFLOW_STEP_KINDS_INVALID, never read as no policy", () => {
    for (const bad of ["user", "user=script;user=agent", "robot=script", "user=script,teleport", "=agent", "user=agent;;managed=agent"]) {
        assert.throws(() => parse(bad), error => error.code === "WORKFLOW_STEP_KINDS_INVALID" && error.message.includes(SETTING), bad);
        assert.throws(() => sdk.workflowStepKindsOptionFromEnv({ [SETTING]: bad }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID", bad);
        // The worker resolves it at start: a malformed value stops it.
        assert.throws(() => resolveWorkflowStepKindPolicy(undefined, { [SETTING]: bad }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID", bad);
    }
    // The Run-as-me mode is set only by the user-session settings: naming it here stops the worker.
    assert.throws(() => resolveWorkflowStepKindPolicy(undefined, { [SETTING]: "user=script" }),
        error => error.code === "WORKFLOW_STEP_KINDS_INVALID" && /PILOTSWARM_USER_SESSION_WORKFLOWS/.test(error.message));
    // An explicit option wins over the variable.
    assert.equal(resolveWorkflowStepKindPolicy(null, { [SETTING]: "user=script" }).modes.managed, undefined);
    assert.throws(() => resolveWorkflowStepKindPolicy("  ", { [SETTING]: "managed=agent" }), error => error.code === "WORKFLOW_STEP_KINDS_INVALID");
    assert.ok(resolveWorkflowStepKindPolicy(undefined, { [SETTING]: "managed=script" }).modes.managed.has("script"));
});

test("create: an agent step in a Run-as-me session is refused, naming the kind and the mode, before anything is written", async () => {
    const policy = parse(POLICY_TEXT);
    const host = { catalog: identityCatalog("user"), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: policy };
    const error = await refusal(createWorkflow(host, { workflowSessionId: "w1", parentSessionId: "me", yaml: AGENT_YAML, actor: ACTOR, operationId: "op-1" }));
    assert.equal(error?.code, CODE, error?.message);
    assert.match(error.message, /agent steps are not allowed in a Run-as-me session \(mode user\)/);
    assert.match(error.message, /Nothing was saved\.$/);
    assert.deepEqual({ kind: error.details.kind, mode: error.details.mode, setting: error.details.setting, states: error.details.states },
        { kind: "agent", mode: "user", setting: SETTING, states: ["ask"] });
    // A script step in the same session goes on (to a store that throws its own error).
    const scripts = await refusal(createWorkflow(host, { workflowSessionId: "w1", parentSessionId: "me", yaml: SCRIPT_YAML, actor: ACTOR, operationId: "op-2" }));
    assert.match(String(scripts?.message), /was used$/);
    // The same in workflow_definition save.
    const never = async () => { throw new Error("binding must not be reached"); };
    const saved = JSON.parse(await workflowDefinitionFromTool({ operation: "save", name: "asker", yaml: AGENT_YAML },
        { callerSessionId: "me", host, toolCallId: "call-1", owner: null, binding: never }));
    assert.equal(saved.error?.code, CODE, JSON.stringify(saved));
});

test("regular sessions and an unset policy are not affected", async () => {
    for (const host of [
        { catalog: identityCatalog("managed"), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: parse(POLICY_TEXT) },
        { catalog: identityCatalog("user"), store: untouchable("store"), duroxideClient: untouchable("duroxide") },
        { catalog: identityCatalog("user"), store: untouchable("store"), duroxideClient: untouchable("duroxide"), stepKinds: null },
    ]) {
        const error = await refusal(createWorkflow(host, { workflowSessionId: "w1", parentSessionId: "p", yaml: AGENT_YAML, actor: ACTOR, operationId: "op-3" }));
        assert.notEqual(error?.code, CODE, error?.message);
        assert.match(String(error?.message), /was used$/);
    }
});

test("Start and replace: a stored definition with an agent step is refused in a Run-as-me session", async () => {
    const compiled = compileWorkflow(AGENT_YAML);
    const store = {
        readRevision: async () => ({ revision: 1, valid: true, irSha256: compiled.irSha256, yamlSha256: compiled.yamlSha256 }),
        readRevisionIr: async () => compiled.ir,
        readDefinition: async () => ({ state: "published", publishedRevision: 1, publishedIrSha256: compiled.irSha256, parentSessionId: "me" }),
        readOperationReceipt: async () => null,
        startLive: async () => { throw new Error("startLive was reached"); },
        replaceDraft: async () => { throw new Error("replaceDraft was reached"); },
    };
    const host = { catalog: identityCatalog("user"), store, duroxideClient: untouchable("duroxide"), stepKinds: parse(POLICY_TEXT) };
    const started = await refusal(applyWorkflowUpdate(host, "w1", { operation: "start", definitionHash: "h", inputs: {} }, { actor: ACTOR, operationId: "op-4" }));
    assert.equal(started?.code, CODE, started?.message);
    assert.match(started.message, /Nothing was started\.$/);
    const replaced = await refusal(applyWorkflowUpdate(host, "w1", { operation: "replace_definition", yaml: AGENT_YAML, expectedRevision: 1 },
        { actor: ACTOR, operationId: "op-5" }));
    assert.equal(replaced?.code, CODE, replaced?.message);
});

test("validate: an error when the session's mode is known, a warning when it is not", async () => {
    const policy = parse(POLICY_TEXT);
    const known = await validateWorkflowYaml(AGENT_YAML, { stepKinds: { policy, mode: "user" } });
    assert.equal(known.valid, false);
    assert.ok(known.errors.some(item => item.code === CODE), JSON.stringify(known.errors));
    const unknown = await validateWorkflowYaml(AGENT_YAML, { stepKinds: { policy, mode: null } });
    assert.ok(unknown.warnings.some(item => item.code === CODE), JSON.stringify(unknown.warnings));
    const managed = await validateWorkflowYaml(AGENT_YAML, { stepKinds: { policy, mode: "managed" } });
    assert.ok(![...managed.errors, ...managed.warnings].some(item => item.code === CODE));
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
        store, catalog: { getSession: async () => null, getSessionEvents: async () => [], getSessionIdentity: async () => ({ mode }) },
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

test("run time: an agent step of a Run-as-me Workflow is refused before it starts, whatever its definition was checked against", async () => {
    const { entered, error } = await enterFirstState(AGENT_YAML, "user", parse(POLICY_TEXT));
    assert.equal(error?.message, "enterNode reached", error?.stack);
    const refused = refusedAtRun(entered);
    assert.ok(refused, JSON.stringify(entered?.immediate));
    assert.equal(refused.outcome, "unavailable");
    assert.equal(entered.immediate.resultKind, "runtime_error");
    assert.match(refused.message, /agent steps are not allowed in a Run-as-me session \(mode user\)/);
    assert.deepEqual({ kind: refused.details.kind, mode: refused.details.mode, state: refused.details.state },
        { kind: "agent", mode: "user", state: "ask" });
    // Nothing of the agent was prepared for the admission.
    assert.equal(entered.agent ?? null, null);
});

test("run time: regular sessions, scripts in Run-as-me sessions and an unset policy are not refused", async () => {
    for (const [yaml, mode, policy] of [
        [AGENT_YAML, "managed", parse(POLICY_TEXT)],
        [SCRIPT_YAML, "user", parse(POLICY_TEXT)],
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

test("parse: an unset variable leaves regular sessions unrestricted; Run-as-me follows the user-session settings", () => {
    for (const env of [{}, { OTHER: "x" }]) {
        for (const [settings, userKinds] of [[USER_OFF, []], [USER_SCRIPTS, ["script"]],
            [parseUserSessionSettings({}), ["agent", "script"]]]) {
            const policy = sdk.workflowStepKindsOptionFromEnv(env, settings).workflowStepKinds;
            for (const kind of ["agent", "script", "decision", "spawn"]) {
                assert.equal(workflowStepKindAllowed(policy, "managed", kind), true, `managed ${kind}`);
                assert.equal(workflowStepKindAllowed(policy, "user", kind), userKinds.includes(kind), `user ${kind} under ${[...settings.stepKinds]}`);
            }
        }
    }
});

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
            getSessionIdentity: async () => ({ mode }) },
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

test("SEC-SI28-001: admitted agent, decision and spawn steps are refused under user=script and never reach their effect handlers", async () => {
    const policy = parse("user=script");
    for (const [yaml, activity, kind] of [[DECISION_YAML, "runDecision", "decision"], [SPAWN_YAML, "spawnChild", "spawn"]]) {
        const { value, error, reached } = await runAdmittedEffect(yaml, activity, "user", policy);
        assert.equal(error, null, `${activity}: ${error?.stack}`);
        assert.deepEqual(reached, [], `${activity} reached ${reached.join(", ")}`);
        assert.equal(value?.kind, "result", JSON.stringify(value));
        const refused = refusalEnvelope(value.result);
        assert.ok(refused, `${activity}: ${JSON.stringify(value.result)}`);
        assert.equal(refused.outcome, "unavailable");
        assert.equal(refused.details.kind, kind);
        assert.equal(refused.details.mode, "user");
    }
    for (const action of ["spawn", "spawned"]) {
        const { value, error, reached, completed } = await runAdmittedEffect(AGENT_YAML, "spawnAgent", "user", policy, action);
        assert.equal(error, null, `spawnAgent/${action}: ${error?.stack}`);
        assert.deepEqual(reached, [], `spawnAgent/${action} reached ${reached.join(", ")}`);
        assert.deepEqual(value, { wake: true });
        assert.equal(completed.length, 1);
        const refused = refusalEnvelope(completed[0].result);
        assert.ok(refused, JSON.stringify(completed[0].result));
        assert.equal(refused.details.kind, "agent");
        assert.equal(refused.winner, "controller");
    }
});

test("SEC-SI28-001: an admitted step its mode still allows, or with no policy, goes on to its effect", async () => {
    for (const [mode, policy] of [["managed", parse(POLICY_TEXT)], ["user", undefined], ["user", null]]) {
        const { reached } = await runAdmittedEffect(DECISION_YAML, "runDecision", mode, policy);
        assert.ok(reached.length > 0, `${mode} ${String(policy)}: the decision effect was not reached`);
        const spawned = await runAdmittedEffect(AGENT_YAML, "spawnAgent", mode, policy);
        assert.ok(spawned.reached.length > 0 || spawned.error, `${mode}: the agent effect was not reached`);
        assert.equal(spawned.completed.filter(item => refusalEnvelope(item.result)).length, 0);
    }
});

test("Run-as-me scripts: an admitted script step is refused after a restart under a policy that no longer allows scripts; a policy with user=agent,script still runs it", async () => {
    const refusedRun = await runAdmittedEffect(SCRIPT_YAML, "runScript", "user", parse("managed=agent,script,decision,spawn;user=agent"));
    assert.equal(refusedRun.error, null, refusedRun.error?.stack);
    assert.deepEqual(refusedRun.reached, [], `runScript reached ${refusedRun.reached.join(", ")}`);
    assert.equal(refusedRun.value?.kind, "result", JSON.stringify(refusedRun.value));
    const refused = refusalEnvelope(refusedRun.value.result);
    assert.ok(refused, JSON.stringify(refusedRun.value.result));
    assert.deepEqual({ kind: refused.details.kind, mode: refused.details.mode }, { kind: "script", mode: "user" });
    const allowed = await runAdmittedEffect(SCRIPT_YAML, "runScript", "user", parse("managed=agent,script,decision,spawn;user=agent,script"));
    assert.equal(allowed.value?.kind === "result" && refusalEnvelope(allowed.value.result) !== null, false,
        `user=agent,script must not refuse a script: ${JSON.stringify(allowed.value)}`);
});
